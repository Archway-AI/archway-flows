use std::collections::BTreeMap;

use bytes::Bytes;
use flows_data::BlobStore;
use flows_http::{
    HeaderValueSpec, HttpClient, HttpError, HttpRequest, HttpResponse, PaginationMode, SideEffects,
};
use http::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_sdk::activities::ActivityError;

use super::{data_error, failure, hydrate};

#[derive(Serialize, Deserialize)]
pub struct HttpInput {
    pub org_id: String,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, HeaderValueSpec>,
    pub body: Option<Value>,
    pub side_effects: Option<SideEffects>,
    pub paginate: Option<bool>,
}

fn http_error(error: HttpError) -> ActivityError {
    let permanent = !matches!(
        error,
        HttpError::Timeout | HttpError::DnsResolutionFailed | HttpError::RequestFailed
    );
    failure(error.code(), permanent)
}

fn parse_body(bytes: &Bytes) -> Value {
    serde_json::from_slice(bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(bytes).into_owned()))
}

fn response_json(response: &HttpResponse, body: Value, trace: Value) -> Value {
    let headers: BTreeMap<_, _> = response
        .headers
        .iter()
        .map(|(key, value)| (key.as_str(), String::from_utf8_lossy(value.as_bytes())))
        .collect();
    let mut output =
        json!({"status": response.status.as_u16(), "headers": headers, "trace": trace});
    output["body"] = body;
    // Strip credentials reflected by a server before either storage or Temporal sees them.
    crate::control_plane::sanitize_output(&mut output);
    output
}

impl HttpInput {
    pub(super) async fn execute(
        self,
        client: &HttpClient,
        blobs: &dyn BlobStore,
    ) -> Result<Value, ActivityError> {
        let method = Method::from_bytes(self.method.as_bytes())
            .map_err(|_| http_error(HttpError::InvalidConfig))?;
        let mut request = HttpRequest::new(method, self.url);
        request.headers = self.headers;
        request.side_effects = self.side_effects;
        if let Some(body) = self.body {
            let body = hydrate(blobs, &self.org_id, body)
                .await
                .map_err(data_error)?;
            if !request
                .headers
                .keys()
                .any(|key| key.eq_ignore_ascii_case("content-type"))
            {
                request.headers.insert(
                    "content-type".into(),
                    HeaderValueSpec::Literal("application/json".into()),
                );
            }
            request.body = Some(match body {
                Value::String(text) => Bytes::from(text),
                _ => Bytes::from(
                    serde_json::to_vec(&body).map_err(|_| http_error(HttpError::InvalidConfig))?,
                ),
            });
        }

        // HttpClient resolves secret references only after validating the destination.
        if self.paginate == Some(true) {
            let result = client
                .execute_paginated(&self.org_id, request, PaginationMode::LinkHeader)
                .await
                .map_err(http_error)?;
            let last = result
                .pages
                .last()
                .ok_or_else(|| http_error(HttpError::PaginationError))?;
            let bodies = result
                .pages
                .iter()
                .map(|page| parse_body(&page.body))
                .collect();
            let trace = json!({
                "pages": result.pages.iter().map(|page| page.trace).collect::<Vec<_>>(),
                "truncated": result.truncated,
                "totalBytes": result.total_bytes
            });
            return Ok(response_json(last, Value::Array(bodies), trace));
        }
        let response = client
            .execute(&self.org_id, request)
            .await
            .map_err(http_error)?;
        Ok(response_json(
            &response,
            parse_body(&response.body),
            json!(response.trace),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_transport_failures_are_retryable() {
        for (error, permanent) in [
            (HttpError::SsrfBlocked, true),
            (HttpError::InvalidUrl, true),
            (HttpError::RedirectBlocked, true),
            (HttpError::TooManyRedirects, true),
            (HttpError::ResponseTooLarge, true),
            (HttpError::SecretResolutionFailed, true),
            (HttpError::InvalidConfig, true),
            (HttpError::PaginationError, true),
            (HttpError::Timeout, false),
            (HttpError::DnsResolutionFailed, false),
            (HttpError::RequestFailed, false),
        ] {
            let ActivityError::Application(failure) = http_error(error) else {
                panic!("expected application failure");
            };
            assert_eq!(failure.type_name(), Some(error.code()));
            assert_eq!(failure.is_non_retryable(), permanent);
        }
    }
}

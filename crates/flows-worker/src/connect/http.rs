use std::{collections::HashMap, io::ErrorKind, sync::Arc};

use futures::{StreamExt, stream::BoxStream};
use reqwest::header::{HeaderName, HeaderValue};
use rmcp::{
    model::{ClientJsonRpcMessage, ClientRequest, GetMeta},
    transport::streamable_http_client::{
        SseError, StreamableHttpClient, StreamableHttpError, StreamableHttpPostResponse,
        StreamableHttpResponseLimits,
    },
};
use sse_stream::Sse;
use tokio::time::{Instant, sleep_until, timeout, timeout_at};

use super::{ConnectError, TIMEOUT};

type Headers = HashMap<HeaderName, HeaderValue>;
type HttpError = StreamableHttpError<reqwest::Error>;

#[derive(Clone)]
pub(super) struct PooledConnectHttp {
    http: reqwest::Client,
    org: HeaderValue,
    profile: HeaderValue,
}

impl PooledConnectHttp {
    pub(super) fn new(
        http: reqwest::Client,
        org: &str,
        profile: &str,
    ) -> Result<Self, ConnectError> {
        Ok(Self {
            http,
            org: HeaderValue::from_str(org).map_err(|_| ConnectError::InvalidArgs)?,
            profile: HeaderValue::from_str(profile).map_err(|_| ConnectError::InvalidArgs)?,
        })
    }

    fn headers(&self, mut headers: Headers) -> Headers {
        headers.insert(
            HeaderName::from_static("x-archway-org-id"),
            self.org.clone(),
        );
        headers.insert(
            HeaderName::from_static("x-archway-connect-profile"),
            self.profile.clone(),
        );
        headers.remove("idempotency-key");
        headers
    }
}

impl StreamableHttpClient for PooledConnectHttp {
    type Error = reqwest::Error;

    async fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth: Option<String>,
        headers: Headers,
    ) -> Result<StreamableHttpPostResponse, HttpError> {
        self.post_message_with_response_limits(
            uri,
            message,
            session_id,
            auth,
            headers,
            Default::default(),
        )
        .await
    }

    async fn post_message_with_response_limits(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth: Option<String>,
        headers: Headers,
        limits: StreamableHttpResponseLimits,
    ) -> Result<StreamableHttpPostResponse, HttpError> {
        let mut headers = self.headers(headers);
        if let ClientJsonRpcMessage::Request(request) = &message
            && let ClientRequest::CallToolRequest(call) = &request.request
            && let Some(key) = request
                .request
                .get_meta()
                .get("idempotencyKey")
                .or_else(|| call.params.meta.as_ref()?.get("idempotencyKey"))
        {
            let mut header = key
                .as_str()
                .and_then(|s| HeaderValue::from_str(s).ok())
                .ok_or_else(|| HttpError::ReservedHeaderConflict("idempotency-key".into()))?;
            header.set_sensitive(true);
            headers.insert(HeaderName::from_static("idempotency-key"), header);
        }
        // rmcp owns the request builder. Bound this POST, including any response
        // stream, without imposing a lifetime on the standalone SSE listener.
        let deadline = Instant::now() + TIMEOUT;
        let post = self
            .http
            .post_message_with_response_limits(uri, message, session_id, auth, headers, limits);
        let response = timeout_at(deadline, post)
            .await
            .map_err(|_| HttpError::Io(ErrorKind::TimedOut.into()))??;
        Ok(match response {
            StreamableHttpPostResponse::Sse(stream, session) => StreamableHttpPostResponse::Sse(
                stream.take_until(sleep_until(deadline)).boxed(),
                session,
            ),
            other => other,
        })
    }

    async fn delete_session(
        &self,
        uri: Arc<str>,
        session_id: Arc<str>,
        auth: Option<String>,
        headers: Headers,
    ) -> Result<(), HttpError> {
        let delete = self
            .http
            .delete_session(uri, session_id, auth, self.headers(headers));
        timeout(TIMEOUT, delete)
            .await
            .map_err(|_| HttpError::Io(ErrorKind::TimedOut.into()))?
    }

    async fn get_stream(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth: Option<String>,
        headers: Headers,
    ) -> Result<BoxStream<'static, Result<Sse, SseError>>, HttpError> {
        self.http
            .get_stream(uri, session_id, last_event_id, auth, self.headers(headers))
            .await
    }

    async fn get_stream_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth: Option<String>,
        headers: Headers,
        max_sse_event_size: usize,
    ) -> Result<BoxStream<'static, Result<Sse, SseError>>, HttpError> {
        self.http
            .get_stream_with_max_sse_event_size(
                uri,
                session_id,
                last_event_id,
                auth,
                self.headers(headers),
                max_sse_event_size,
            )
            .await
    }
}

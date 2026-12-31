use std::{collections::BTreeMap, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::Bytes;
use flows_data::{BlobRef, MAX_ORG_WITH_HEX_FILENAME};
use flows_http::{HeaderValueSpec, HttpRequest};
use http::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use temporalio_sdk::activities::ActivityError;

use crate::shadow::ShadowContext;

use super::{
    FlowActivities,
    data::data_error,
    failure, failure_with_message,
    formats::{
        CsvGenerateOptions, CsvHeaders, CsvParseOptions, FormatError, PdfLimits, XmlLimits,
        ZipLimits, csv_generate, csv_parse, pdf_extract_text, xlsx_parse, xml_parse,
    },
    hydrate,
    request::http_error,
};

pub const BLOB_MAX_BYTES: u64 = 52_428_800;
const DEFAULT_MAX_INPUT_BYTES: u64 = 10 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES: u64 = 8 * 1024 * 1024;
const DEFAULT_MAX_ROWS: usize = 100_000;
const MAX_ROWS: usize = 1_000_000;
const MAX_CELLS: usize = 500_000;
const REMOTE_TIMEOUT: Duration = Duration::from_secs(45);
const PUT_RESPONSE_BYTES: usize = 64 * 1024;
const BINARY_CONTENT_TYPE: &str = "application/octet-stream";

const XML_LIMITS: XmlLimits = XmlLimits {
    max_depth: 64,
    max_nodes: 200_000,
    max_text_bytes: 16 * 1024 * 1024,
};
const ZIP_LIMITS: ZipLimits = ZipLimits {
    max_entries: 512,
    max_entry_uncompressed_bytes: 32 * 1024 * 1024,
    max_total_uncompressed_bytes: 96 * 1024 * 1024,
    max_ratio: 100,
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTransformInput {
    pub org_id: String,
    pub operation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub options: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_input_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
}

struct Limits {
    input: usize,
    output: usize,
}

struct Payload {
    bytes: Bytes,
    content_type: Option<String>,
}

fn invalid() -> ActivityError {
    failure("FILE_INVALID_REQUEST", true)
}

fn format_error(error: FormatError) -> ActivityError {
    failure(error.code(), true)
}

fn cap(value: Option<u64>, default: u64) -> Result<usize, ActivityError> {
    let value = value.unwrap_or(default);
    if !(1..=BLOB_MAX_BYTES).contains(&value) {
        return Err(invalid());
    }
    usize::try_from(value).map_err(|_| invalid())
}

fn is_hex_sha256(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn safe_mime(text: &str) -> bool {
    let token = |part: &str| {
        !part.is_empty()
            && part.len() <= 127
            && part.bytes().all(|b| {
                b.is_ascii_alphanumeric()
                    || matches!(
                        b,
                        b'!' | b'#' | b'$' | b'&' | b'^' | b'_' | b'.' | b'+' | b'-'
                    )
            })
    };
    text.len() <= 128
        && text
            .split_once('/')
            .is_some_and(|(a, b)| token(a) && token(b))
}

fn safe_filename(name: &str) -> bool {
    (1..=255).contains(&name.chars().count())
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
        && !name.starts_with(['.', ' '])
        && !name.ends_with(['.', ' '])
}

fn string_option<'a>(
    options: &'a Map<String, Value>,
    key: &str,
) -> Result<Option<&'a str>, ActivityError> {
    match options.get(key) {
        None => Ok(None),
        Some(Value::String(text)) => Ok(Some(text)),
        Some(_) => Err(invalid()),
    }
}

fn row_limit(options: &Map<String, Value>) -> Result<usize, ActivityError> {
    match options.get("maxRows") {
        None => Ok(DEFAULT_MAX_ROWS),
        Some(value) => value
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .filter(|n| (1..=MAX_ROWS).contains(n))
            .ok_or_else(invalid),
    }
}

fn delimiter(options: &Map<String, Value>) -> Result<u8, ActivityError> {
    match string_option(options, "delimiter")? {
        None => Ok(b','),
        Some(text) => match text.as_bytes() {
            [byte] if byte.is_ascii() => Ok(*byte),
            _ => Err(invalid()),
        },
    }
}

fn header_names(values: &[Value]) -> Result<Vec<String>, ActivityError> {
    values
        .iter()
        .map(|v| v.as_str().map(str::to_owned).ok_or_else(invalid))
        .collect()
}

fn blob_ref_from_value(
    org_id: &str,
    value: &Value,
) -> Result<(BlobRef, Option<String>), ActivityError> {
    let inner = value
        .as_object()
        .filter(|map| map.len() == 1)
        .and_then(|map| map.get("$blob"))
        .and_then(Value::as_object)
        .filter(|inner| {
            inner
                .keys()
                .all(|k| matches!(k.as_str(), "sha256" | "contentType" | "bytes" | "filename"))
        })
        .ok_or_else(invalid)?;
    let sha256 = inner
        .get("sha256")
        .and_then(Value::as_str)
        .filter(|sha| is_hex_sha256(sha))
        .ok_or_else(invalid)?;
    let bytes = inner
        .get("bytes")
        .and_then(Value::as_u64)
        .filter(|n| *n <= BLOB_MAX_BYTES)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(invalid)?;
    let content_type = match inner.get("contentType") {
        None => None,
        Some(Value::String(text)) if safe_mime(text) => Some(text.clone()),
        Some(_) => return Err(invalid()),
    };
    Ok((
        BlobRef {
            sha256: sha256.to_owned(),
            bytes,
            org_id: org_id.to_owned(),
            storage_key: format!("{sha256}.blob"),
        },
        content_type,
    ))
}

fn is_blob_value(value: &Value) -> bool {
    value
        .as_object()
        .is_some_and(|map| map.contains_key("$blob"))
}

impl FlowActivities {
    async fn read_blob(
        &self,
        org_id: &str,
        value: &Value,
        max: usize,
    ) -> Result<Payload, ActivityError> {
        let (reference, content_type) = blob_ref_from_value(org_id, value)?;
        if reference.bytes > max {
            return Err(failure("FILE_LIMIT_EXCEEDED", true));
        }
        let bytes = self
            .blob_store
            .get(org_id, &reference)
            .await
            .map_err(data_error)?;
        Ok(Payload {
            bytes,
            content_type,
        })
    }

    async fn source_value(
        &self,
        org_id: &str,
        source: Option<&Value>,
        max: usize,
    ) -> Result<Value, ActivityError> {
        let source = source.ok_or_else(invalid)?;
        if is_blob_value(source) {
            let payload = self.read_blob(org_id, source, max).await?;
            return serde_json::from_slice(&payload.bytes)
                .map_err(|_| failure("FILE_MALFORMED", true));
        }
        hydrate(&*self.blob_store, org_id, source.clone())
            .await
            .map_err(data_error)
    }

    async fn source_bytes(
        &self,
        org_id: &str,
        source: Option<&Value>,
        binary: bool,
        max: usize,
    ) -> Result<Payload, ActivityError> {
        let source = source.ok_or_else(invalid)?;
        if is_blob_value(source) {
            return self.read_blob(org_id, source, max).await;
        }
        let value = hydrate(&*self.blob_store, org_id, source.clone())
            .await
            .map_err(data_error)?;
        let (bytes, content_type) = match value {
            Value::String(text) if binary => (
                STANDARD
                    .decode(text.trim())
                    .map_err(|_| failure("FILE_MALFORMED", true))?,
                None,
            ),
            Value::String(text) => (text.into_bytes(), Some("text/plain")),
            other => (
                serde_json::to_vec(&other).map_err(|_| invalid())?,
                Some("application/json"),
            ),
        };
        if bytes.len() > max {
            return Err(failure("FILE_LIMIT_EXCEEDED", true));
        }
        Ok(Payload {
            bytes: Bytes::from(bytes),
            content_type: content_type.map(str::to_owned),
        })
    }

    async fn store_blob(
        &self,
        org_id: &str,
        bytes: Bytes,
        content_type: &str,
        filename: Option<&str>,
    ) -> Result<Value, ActivityError> {
        if bytes.len() as u64 > BLOB_MAX_BYTES {
            return Err(failure("FILE_LIMIT_EXCEEDED", true));
        }
        if org_id.len() > MAX_ORG_WITH_HEX_FILENAME {
            return Err(failure("FILE_UNSUPPORTED_BLOB_ORG", true));
        }
        let stored = self
            .blob_store
            .put(org_id, bytes)
            .await
            .map_err(data_error)?;
        if !is_hex_sha256(&stored.sha256) || stored.storage_key != format!("{}.blob", stored.sha256)
        {
            return Err(failure("FILE_UNSUPPORTED_BLOB_ORG", true));
        }
        let mut inner = json!({
            "sha256": stored.sha256,
            "contentType": content_type,
            "bytes": stored.bytes,
        });
        if let Some(name) = filename {
            inner["filename"] = json!(name);
        }
        Ok(json!({ "$blob": inner }))
    }

    async fn finish(
        &self,
        input: &FileTransformInput,
        limits: &Limits,
        value: Value,
        content_type: &str,
    ) -> Result<Value, ActivityError> {
        let bytes = serde_json::to_vec(&value).map_err(|_| invalid())?;
        if bytes.len() > limits.output {
            return Err(failure("FILE_LIMIT_EXCEEDED", true));
        }
        if input.output_mode.as_deref() == Some("blob") {
            let filename = string_option(&input.options, "filename")?.filter(|n| safe_filename(n));
            return self
                .store_blob(&input.org_id, Bytes::from(bytes), content_type, filename)
                .await;
        }
        self.externalize(&input.org_id, value).await
    }

    #[cfg(test)]
    pub(super) async fn transform_file(
        &self,
        input: FileTransformInput,
    ) -> Result<Value, ActivityError> {
        self.transform_file_with_context(input, ShadowContext::default())
            .await
    }

    pub(super) async fn transform_file_with_context(
        &self,
        input: FileTransformInput,
        shadow_ctx: ShadowContext,
    ) -> Result<Value, ActivityError> {
        flows_data::validate_org_id(&input.org_id).map_err(data_error)?;
        if !matches!(input.output_mode.as_deref(), None | Some("json" | "blob")) {
            return Err(invalid());
        }
        let limits = Limits {
            input: cap(input.max_input_bytes, DEFAULT_MAX_INPUT_BYTES)?,
            output: cap(input.max_output_bytes, DEFAULT_MAX_OUTPUT_BYTES)?,
        };
        let _permit = self
            .acquire_connector(&input.org_id, "file_transform")
            .await?;
        match input.operation.as_str() {
            "csv_parse" => self.csv_parse_op(&input, &limits).await,
            "csv_generate" | "json_to_csv" => self.csv_generate_op(&input, &limits).await,
            "xml_parse" => self.xml_parse_op(&input, &limits).await,
            "xlsx_parse" => self.xlsx_parse_op(&input, &limits).await,
            "pdf_extract_text" => self.pdf_op(&input, &limits).await,
            "blob_fetch" => self.blob_fetch_op(&input, &limits).await,
            "blob_put" => self.blob_put_op(&input, &limits, shadow_ctx).await,
            _ => Err(invalid()),
        }
    }

    async fn csv_parse_op(
        &self,
        input: &FileTransformInput,
        limits: &Limits,
    ) -> Result<Value, ActivityError> {
        let headers = match input.options.get("headers") {
            None | Some(Value::Bool(true)) => CsvHeaders::FirstRow,
            Some(Value::Bool(false)) => CsvHeaders::None,
            Some(Value::Array(names)) => CsvHeaders::Explicit(header_names(names)?),
            Some(_) => return Err(invalid()),
        };
        let options = CsvParseOptions {
            delimiter: delimiter(&input.options)?,
            headers,
            max_rows: row_limit(&input.options)?,
            max_cells: MAX_CELLS,
            max_output_bytes: limits.output,
        };
        let payload = self
            .source_bytes(&input.org_id, input.source.as_ref(), false, limits.input)
            .await?;
        let parsed = parse_blocking(move || csv_parse(&payload.bytes, &options)).await?;
        self.finish(input, limits, parsed, "application/json").await
    }

    async fn csv_generate_op(
        &self,
        input: &FileTransformInput,
        limits: &Limits,
    ) -> Result<Value, ActivityError> {
        let rows = self
            .source_value(&input.org_id, input.source.as_ref(), limits.input)
            .await?;
        let rows = match rows {
            Value::Object(_) if input.operation == "json_to_csv" => Value::Array(vec![rows]),
            other => other,
        };
        let (explicit, include_header) = match input.options.get("headers") {
            None | Some(Value::Bool(true)) => (None, true),
            Some(Value::Bool(false)) => (None, false),
            Some(Value::Array(names)) => (Some(header_names(names)?), true),
            Some(_) => return Err(invalid()),
        };
        let options = CsvGenerateOptions {
            delimiter: delimiter(&input.options)?,
            headers: explicit,
            include_header,
            formula_safe: true,
            max_bytes: limits.output,
        };
        let generated = parse_blocking(move || csv_generate(&rows, &options)).await?;
        let content_type = string_option(&input.options, "contentType")?.unwrap_or("text/csv");
        if !safe_mime(content_type) {
            return Err(invalid());
        }
        if input.output_mode.as_deref() == Some("blob") {
            let filename = string_option(&input.options, "filename")?.filter(|n| safe_filename(n));
            return self
                .store_blob(
                    &input.org_id,
                    Bytes::from(generated),
                    content_type,
                    filename,
                )
                .await;
        }
        let text = String::from_utf8(generated).map_err(|_| failure("FILE_MALFORMED", true))?;
        let value = json!({"text": text, "bytes": text.len(), "contentType": content_type});
        self.finish(input, limits, value, "application/json").await
    }

    async fn xml_parse_op(
        &self,
        input: &FileTransformInput,
        limits: &Limits,
    ) -> Result<Value, ActivityError> {
        let payload = self
            .source_bytes(&input.org_id, input.source.as_ref(), false, limits.input)
            .await?;
        let parsed = parse_blocking(move || xml_parse(&payload.bytes, &XML_LIMITS)).await?;
        self.finish(input, limits, parsed, "application/json").await
    }

    async fn xlsx_parse_op(
        &self,
        input: &FileTransformInput,
        limits: &Limits,
    ) -> Result<Value, ActivityError> {
        let sheet = string_option(&input.options, "sheetName")?.map(str::to_owned);
        let max_rows = row_limit(&input.options)?;
        let max_output = limits.output;
        let payload = self
            .source_bytes(&input.org_id, input.source.as_ref(), true, limits.input)
            .await?;
        let parsed = parse_blocking(move || {
            xlsx_parse(
                &payload.bytes,
                sheet.as_deref(),
                &ZIP_LIMITS,
                max_rows,
                max_output,
            )
        })
        .await?;
        self.finish(input, limits, parsed, "application/json").await
    }

    async fn pdf_op(
        &self,
        input: &FileTransformInput,
        limits: &Limits,
    ) -> Result<Value, ActivityError> {
        let pdf_limits = PdfLimits {
            max_objects: 200_000,
            max_stream_decoded_bytes: 16 * 1024 * 1024,
            max_total_decoded_bytes: 64 * 1024 * 1024,
            max_ratio: 200,
            max_text_bytes: limits.output,
        };
        let payload = self
            .source_bytes(&input.org_id, input.source.as_ref(), true, limits.input)
            .await?;
        let parsed = parse_blocking(move || pdf_extract_text(&payload.bytes, &pdf_limits)).await?;
        self.finish(input, limits, parsed, "application/json").await
    }

    async fn blob_fetch_op(
        &self,
        input: &FileTransformInput,
        limits: &Limits,
    ) -> Result<Value, ActivityError> {
        let url = input.url.clone().ok_or_else(invalid)?;
        let mut request = HttpRequest::new(Method::GET, url);
        request.headers = self.remote_headers(input)?;
        request
            .headers
            .insert("accept".into(), HeaderValueSpec::Literal("*/*".into()));
        let client = self
            .outbound
            .client_with_redirects(limits.input, REMOTE_TIMEOUT, 5)
            .map_err(http_error)?;
        let response = client
            .execute(&input.org_id, request)
            .await
            .map_err(http_error)?;
        remote_status(response.status)?;
        let content_type = response
            .headers
            .get(http::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| safe_mime(value))
            .or_else(|| {
                string_option(&input.options, "contentType")
                    .ok()
                    .flatten()
                    .filter(|value| safe_mime(value))
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| BINARY_CONTENT_TYPE.to_owned());
        let filename = string_option(&input.options, "filename")?.filter(|n| safe_filename(n));
        self.store_blob(&input.org_id, response.body, &content_type, filename)
            .await
    }

    async fn blob_put_op(
        &self,
        input: &FileTransformInput,
        limits: &Limits,
        shadow_ctx: ShadowContext,
    ) -> Result<Value, ActivityError> {
        let url = input.url.clone().ok_or_else(invalid)?;
        let key = input
            .idempotency_key
            .as_deref()
            .filter(|k| (8..=128).contains(&k.len()) && k.bytes().all(|b| b.is_ascii_graphic()))
            .ok_or_else(invalid)?;
        let payload = self
            .source_bytes(&input.org_id, input.source.as_ref(), false, limits.input)
            .await?;
        let content_type = string_option(&input.options, "contentType")?
            .map(str::to_owned)
            .or(payload.content_type.clone())
            .unwrap_or_else(|| BINARY_CONTENT_TYPE.to_owned());
        if !safe_mime(&content_type) {
            return Err(invalid());
        }
        let digest = hex::encode(Sha256::digest(&payload.bytes));
        let size = payload.bytes.len();
        let headers = self.remote_headers(input)?;
        if let Some(sink) = &self.shadow_sink {
            let flow_slug = shadow_ctx.flow_slug.as_deref().unwrap_or("unknown");
            let run_id = shadow_ctx.run_id.as_deref().unwrap_or("unknown");
            let step_id = shadow_ctx.step_id.as_deref().unwrap_or("blob_put");
            let shadow_out = sink
                .sink_http_mutation(
                    &input.org_id,
                    flow_slug,
                    run_id,
                    step_id,
                    &url,
                    "PUT",
                    json!({
                        "bytes": size,
                        "sha256": digest,
                        "contentType": content_type,
                        "idempotencyKey": key,
                    }),
                )
                .await
                .map_err(|msg| failure_with_message("SHADOW_SINK_ERROR", msg, false))?;
            return Ok(json!({
                "status": shadow_out.get("status").and_then(Value::as_u64).unwrap_or(200),
                "bytes": size,
                "sha256": digest,
                "idempotencyKey": key,
                "shadow": true,
                "receiptId": shadow_out.get("receiptId").cloned().unwrap_or(Value::Null),
            }));
        }
        let mut request = HttpRequest::new(Method::PUT, url);
        request.headers = headers;
        request.headers.insert(
            "content-type".into(),
            HeaderValueSpec::Literal(content_type),
        );
        request.headers.insert(
            "idempotency-key".into(),
            HeaderValueSpec::Literal(key.to_owned()),
        );
        request.body = Some(payload.bytes);
        let client = self
            .outbound
            .client(PUT_RESPONSE_BYTES, REMOTE_TIMEOUT)
            .map_err(http_error)?;
        let response = client
            .execute(&input.org_id, request)
            .await
            .map_err(http_error)?;
        remote_status(response.status)?;
        Ok(json!({
            "status": response.status.as_u16(),
            "bytes": size,
            "sha256": digest,
            "idempotencyKey": key,
        }))
    }

    fn remote_headers(
        &self,
        input: &FileTransformInput,
    ) -> Result<BTreeMap<String, HeaderValueSpec>, ActivityError> {
        let mut headers = BTreeMap::new();
        if let Some(reference) = &input.credential_ref {
            if !reference.starts_with("connect:") {
                return Err(invalid());
            }
            headers.insert(
                "authorization".into(),
                HeaderValueSpec::SecretRef {
                    secret_ref: reference.clone(),
                    prefix: Some("Bearer ".into()),
                },
            );
        }
        Ok(headers)
    }
}

fn remote_status(status: http::StatusCode) -> Result<(), ActivityError> {
    if status.is_success() {
        Ok(())
    } else if status.as_u16() == 429 || status.is_server_error() {
        Err(failure("FILE_REMOTE_UNAVAILABLE", false))
    } else {
        Err(failure("FILE_REMOTE_REJECTED", true))
    }
}

async fn parse_blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, FormatError> + Send + 'static,
) -> Result<T, ActivityError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| failure("FILE_PARSE_ABORTED", true))?
        .map_err(format_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::activities::{
        formats::crc32,
        outbound_testkit::{
            API_KEY, Mock, Reply, Seen, expect_code, flow_activities, mock, strict_activities,
        },
    };
    use axum::http::StatusCode;
    use flows_data::{BlobStore, InMemoryBlobStore};
    use std::sync::Arc;

    fn input(operation: &str, source: Option<Value>, options: Value) -> FileTransformInput {
        FileTransformInput {
            org_id: "org".into(),
            operation: operation.into(),
            source,
            url: None,
            credential_ref: None,
            options: options.as_object().cloned().unwrap_or_default(),
            output_mode: None,
            max_input_bytes: None,
            max_output_bytes: None,
            idempotency_key: None,
        }
    }

    fn local() -> FlowActivities {
        flow_activities(&[], None)
    }

    fn bytes_reply(content_type: &'static str, body: Vec<u8>) -> Reply {
        Arc::new(move |_: &Seen| {
            (
                StatusCode::OK,
                vec![("content-type", content_type.to_owned())],
                body.clone(),
            )
        })
    }

    fn zip_stored(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();
        for (name, data) in entries {
            let offset = out.len() as u32;
            let crc = crc32(data);
            let mut local = Vec::new();
            local.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            local.extend_from_slice(&[20, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
            local.extend_from_slice(&crc.to_le_bytes());
            local.extend_from_slice(&(data.len() as u32).to_le_bytes());
            local.extend_from_slice(&(data.len() as u32).to_le_bytes());
            local.extend_from_slice(&(name.len() as u16).to_le_bytes());
            local.extend_from_slice(&0u16.to_le_bytes());
            local.extend_from_slice(name.as_bytes());
            local.extend_from_slice(data);
            out.extend_from_slice(&local);
            central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            central.extend_from_slice(&[20, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
            central.extend_from_slice(&crc.to_le_bytes());
            central.extend_from_slice(&(data.len() as u32).to_le_bytes());
            central.extend_from_slice(&(data.len() as u32).to_le_bytes());
            central.extend_from_slice(&(name.len() as u16).to_le_bytes());
            central.extend_from_slice(&[0; 12]);
            central.extend_from_slice(&offset.to_le_bytes());
            central.extend_from_slice(name.as_bytes());
        }
        let start = out.len() as u32;
        out.extend_from_slice(&central);
        out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        out.extend_from_slice(&[0, 0, 0, 0]);
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(central.len() as u32).to_le_bytes());
        out.extend_from_slice(&start.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    fn workbook() -> Vec<u8> {
        zip_stored(&[
            (
                "xl/workbook.xml",
                br#"<?xml version="1.0"?><workbook xmlns="x" xmlns:r="r"><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                br#"<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="t" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            (
                "xl/sharedStrings.xml",
                br#"<?xml version="1.0"?><sst><si><t>id</t></si><si><t>name</t></si><si><t>Ada</t></si></sst>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                br#"<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>7</v></c><c r="B2" t="s"><v>2</v></c></row></sheetData></worksheet>"#,
            ),
        ])
    }

    fn pdf() -> Vec<u8> {
        let content = b"BT /F1 12 Tf (Hello) Tj ET\nBT (Archway \\(PDF\\)) Tj ET";
        let mut doc = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n4 0 obj\n".to_vec();
        doc.extend_from_slice(format!("<< /Length {} >>\nstream\n", content.len()).as_bytes());
        doc.extend_from_slice(content);
        doc.extend_from_slice(b"\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");
        doc
    }

    async fn run(a: &FlowActivities, request: FileTransformInput) -> Result<Value, ActivityError> {
        a.transform_file(request).await
    }

    #[tokio::test]
    async fn csv_round_trips_with_strict_parsing() {
        let a = local();
        let parsed = run(
            &a,
            input(
                "csv_parse",
                Some(json!("id,note\r\n1,\"a,\"\"b\"\"\nc\"\r\n2,plain\r\n")),
                json!({}),
            ),
        )
        .await
        .unwrap();
        assert_eq!(parsed["rowCount"], 2);
        assert_eq!(parsed["rows"][0]["note"], "a,\"b\"\nc");
        let tabbed = run(
            &a,
            input(
                "csv_parse",
                Some(json!("a\tb\n1\t2")),
                json!({"delimiter": "\t", "headers": ["x", "y"]}),
            ),
        )
        .await
        .unwrap();
        assert_eq!(tabbed["rows"][0], json!({"x": "a", "y": "b"}));
        for bad in ["a,b\n\"1,2", "a,b\n1\"x,2", "a,b\n1,2,3"] {
            expect_code(
                run(&a, input("csv_parse", Some(json!(bad)), json!({}))).await,
                "FILE_MALFORMED",
                true,
            );
        }
        expect_code(
            run(
                &a,
                input(
                    "csv_parse",
                    Some(json!("a\n1\n2\n3")),
                    json!({"maxRows": 2}),
                ),
            )
            .await,
            "FILE_LIMIT_EXCEEDED",
            true,
        );
        let rows = json!([{"id": 1, "note": "=SUM(A1)"}, {"id": 2, "note": "a,b"}]);
        for operation in ["csv_generate", "json_to_csv"] {
            let generated = run(&a, input(operation, Some(rows.clone()), json!({})))
                .await
                .unwrap();
            assert_eq!(generated["text"], "id,note\r\n1,'=SUM(A1)\r\n2,\"a,b\"\r\n");
        }
        let single = run(&a, input("json_to_csv", Some(json!({"id": 3})), json!({})))
            .await
            .unwrap();
        assert_eq!(single["text"], "id\r\n3\r\n");
        let mut capped = input("csv_generate", Some(rows), json!({}));
        capped.max_output_bytes = Some(8);
        expect_code(run(&a, capped).await, "FILE_LIMIT_EXCEEDED", true);
    }

    #[tokio::test]
    async fn xml_parsing_refuses_doctype_and_entity_expansion() {
        let a = local();
        let ok = run(
            &a,
            input(
                "xml_parse",
                Some(json!("<a x=\"1\"><b>t</b></a>")),
                json!({}),
            ),
        )
        .await
        .unwrap();
        assert_eq!(ok["name"], "a");
        let bomb = r#"<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]><lolz>&lol2;</lolz>"#;
        let xxe = r#"<!DOCTYPE d [<!ENTITY x SYSTEM "file:///etc/passwd">]><d>&x;</d>"#;
        for payload in [bomb, xxe, "<a>&unknown;</a>"] {
            expect_code(
                run(&a, input("xml_parse", Some(json!(payload)), json!({}))).await,
                "FILE_FORBIDDEN_CONSTRUCT",
                true,
            );
        }
        expect_code(
            run(&a, input("xml_parse", Some(json!("<a><b></a>")), json!({}))).await,
            "FILE_MALFORMED",
            true,
        );
    }

    #[tokio::test]
    async fn xlsx_parsing_reads_shared_strings_and_refuses_zip_bombs() {
        let a = local();
        let source = json!(STANDARD.encode(workbook()));
        let parsed = run(
            &a,
            input(
                "xlsx_parse",
                Some(source.clone()),
                json!({"sheetName": "Orders"}),
            ),
        )
        .await
        .unwrap();
        assert_eq!(parsed["rows"][0], json!({"id": 7, "name": "Ada"}));
        expect_code(
            run(
                &a,
                input(
                    "xlsx_parse",
                    Some(json!(STANDARD.encode(b"PK not a zip"))),
                    json!({}),
                ),
            )
            .await,
            "FILE_MALFORMED",
            true,
        );
        let mut bomb = zip_stored(&[("xl/workbook.xml", b"<workbook/>")]);
        let central = bomb.len() - 22 - 46 - "xl/workbook.xml".len();
        bomb[central + 10..central + 12].copy_from_slice(&8u16.to_le_bytes());
        bomb[central + 24..central + 28].copy_from_slice(&0x4000_0000u32.to_le_bytes());
        expect_code(
            run(
                &a,
                input("xlsx_parse", Some(json!(STANDARD.encode(bomb))), json!({})),
            )
            .await,
            "FILE_LIMIT_EXCEEDED",
            true,
        );
    }

    #[tokio::test]
    async fn pdf_text_is_extracted_with_a_page_count() {
        let a = local();
        let extracted = run(
            &a,
            input(
                "pdf_extract_text",
                Some(json!(STANDARD.encode(pdf()))),
                json!({}),
            ),
        )
        .await
        .unwrap();
        assert_eq!(extracted["pageCount"], 1);
        let text = extracted["text"].as_str().unwrap();
        assert!(text.contains("Hello") && text.contains("Archway (PDF)"));
        expect_code(
            run(
                &a,
                input(
                    "pdf_extract_text",
                    Some(json!(STANDARD.encode(b"hello"))),
                    json!({}),
                ),
            )
            .await,
            "FILE_MALFORMED",
            true,
        );
        expect_code(
            run(
                &a,
                input(
                    "pdf_extract_text",
                    Some(json!("%%%not base64%%%")),
                    json!({}),
                ),
            )
            .await,
            "FILE_MALFORMED",
            true,
        );
    }

    #[tokio::test]
    async fn blob_output_is_content_addressed_org_scoped_and_isolated() {
        let store: Arc<dyn BlobStore> = Arc::new(InMemoryBlobStore::new());
        let a = flow_activities(&[], Some(store.clone()));
        let mut request = input(
            "csv_parse",
            Some(json!("a\n1")),
            json!({"filename": "rows.json"}),
        );
        request.output_mode = Some("blob".into());
        let reference = run(&a, request).await.unwrap();
        let inner = &reference["$blob"];
        assert_eq!(inner["contentType"], "application/json");
        assert_eq!(inner["filename"], "rows.json");
        let sha = inner["sha256"].as_str().unwrap();
        assert!(is_hex_sha256(sha));
        let roundtrip = run(
            &a,
            input("csv_generate", Some(reference.clone()), json!({})),
        )
        .await;
        expect_code(roundtrip, "FILE_MALFORMED", true);

        let mut other = input("xml_parse", Some(reference.clone()), json!({}));
        other.org_id = "other".into();
        expect_code(run(&a, other).await, "BLOB_NOT_FOUND", true);

        for sha in [
            "../../etc/passwd",
            "ABCDEF",
            &"g".repeat(64),
            "",
            &"a".repeat(63),
        ] {
            let forged = json!({"$blob": {"sha256": sha, "contentType": "text/csv", "bytes": 3}});
            expect_code(
                run(&a, input("csv_parse", Some(forged), json!({}))).await,
                "FILE_INVALID_REQUEST",
                true,
            );
        }
        let extra = json!({"$blob": {"sha256": sha, "contentType": "text/csv", "bytes": 3, "path": "/etc"}});
        expect_code(
            run(&a, input("csv_parse", Some(extra), json!({}))).await,
            "FILE_INVALID_REQUEST",
            true,
        );
        let wrong_size = json!({"$blob": {"sha256": sha, "contentType": "text/csv", "bytes": 1}});
        assert!(
            run(&a, input("csv_parse", Some(wrong_size), json!({})))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn blob_fetch_stores_the_payload_and_returns_a_typed_reference() {
        let server = mock(bytes_reply(
            "text/csv; charset=utf-8",
            b"a,b\n1,2\n".to_vec(),
        ))
        .await;
        let a = flow_activities(&[server.addr], None);
        let mut fetch = input("blob_fetch", None, json!({"filename": "orders.csv"}));
        fetch.url = Some(server.url("/export.csv"));
        fetch.credential_ref = Some("connect:primary/export".into());
        let reference = run(&a, fetch).await.unwrap();
        assert_eq!(reference["$blob"]["contentType"], "text/csv");
        assert_eq!(reference["$blob"]["bytes"], 8);
        assert_eq!(reference["$blob"]["filename"], "orders.csv");
        let seen = &server.requests()[0];
        assert!(
            seen.headers["authorization"]
                .to_str()
                .unwrap()
                .starts_with("Bearer sk-test-")
        );
        assert!(!reference.to_string().contains("sk-test-"));
        let parsed = run(&a, input("csv_parse", Some(reference), json!({})))
            .await
            .unwrap();
        assert_eq!(parsed["rows"][0], json!({"a": "1", "b": "2"}));
    }

    struct CountingStore {
        inner: InMemoryBlobStore,
        puts: std::sync::atomic::AtomicUsize,
    }

    #[async_trait::async_trait]
    impl BlobStore for CountingStore {
        async fn put(&self, org_id: &str, bytes: Bytes) -> Result<BlobRef, flows_data::DataError> {
            self.puts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.inner.put(org_id, bytes).await
        }

        async fn get(
            &self,
            org_id: &str,
            blob_ref: &BlobRef,
        ) -> Result<Bytes, flows_data::DataError> {
            self.inner.get(org_id, blob_ref).await
        }
    }

    #[tokio::test]
    async fn blob_fetch_falls_back_to_a_safe_content_type() {
        let server = mock(bytes_reply("not a mime", b"x".to_vec())).await;
        let a = flow_activities(&[server.addr], None);
        let mut fetch = input("blob_fetch", None, json!({"contentType": "bad type"}));
        fetch.url = Some(server.url("/x"));
        let reference = run(&a, fetch).await.unwrap();
        assert_eq!(
            reference["$blob"]["contentType"],
            "application/octet-stream"
        );
        let mut fetch = input("blob_fetch", None, json!({"contentType": "text/plain"}));
        fetch.url = Some(server.url("/x"));
        let reference = run(&a, fetch).await.unwrap();
        assert_eq!(reference["$blob"]["contentType"], "text/plain");
    }

    #[tokio::test]
    async fn unsupported_blob_org_is_rejected_before_any_write() {
        let store = Arc::new(CountingStore {
            inner: InMemoryBlobStore::new(),
            puts: std::sync::atomic::AtomicUsize::new(0),
        });
        let server = mock(bytes_reply("text/plain", b"x".to_vec())).await;
        let a = flow_activities(&[server.addr], Some(store.clone()));
        let mut fetch = input("blob_fetch", None, json!({}));
        fetch.org_id = "o".repeat(100);
        fetch.url = Some(server.url("/x"));
        expect_code(run(&a, fetch).await, "FILE_UNSUPPORTED_BLOB_ORG", true);
        assert_eq!(store.puts.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn blob_fetch_enforces_the_byte_cap_ssrf_redirects_and_status() {
        let server = mock(bytes_reply("application/octet-stream", vec![7; 2048])).await;
        let a = flow_activities(&[server.addr], None);
        let mut fetch = input("blob_fetch", None, json!({}));
        fetch.url = Some(server.url("/big"));
        fetch.max_input_bytes = Some(1024);
        expect_code(run(&a, fetch).await, "RESPONSE_TOO_LARGE", true);

        let strict = strict_activities();
        let mut plain = input("blob_fetch", None, json!({}));
        plain.url = Some(server.url("/plain"));
        expect_code(run(&strict, plain).await, "SSRF_BLOCKED", true);
        for url in [
            "https://169.254.169.254/latest/meta-data",
            "https://127.0.0.1/",
            "https://10.1.2.3/x",
            "https://localhost/x",
        ] {
            let mut blocked = input("blob_fetch", None, json!({}));
            blocked.url = Some(url.into());
            expect_code(run(&a, blocked).await, "SSRF_BLOCKED", true);
        }

        let target = mock(bytes_reply("text/plain", b"secret".to_vec())).await;
        let location = target.url("/data");
        let redirect: Reply = Arc::new(move |_: &Seen| {
            (
                StatusCode::FOUND,
                vec![("location", location.clone())],
                Vec::new(),
            )
        });
        let hop = mock(redirect).await;
        let a = flow_activities(&[hop.addr, target.addr], None);
        let mut follow = input("blob_fetch", None, json!({}));
        follow.url = Some(hop.url("/start"));
        let fetched = run(&a, follow).await.unwrap();
        let (reference, _) = blob_ref_from_value("org", &fetched).unwrap();
        let bytes = a.blob_store.get("org", &reference).await.unwrap();
        assert_eq!(bytes.as_ref(), b"secret");
        assert_eq!(target.requests().len(), 1);

        let ssrf_redirect: Reply = Arc::new(|_: &Seen| {
            (
                StatusCode::FOUND,
                vec![("location", "http://169.254.169.254/latest/meta-data".into())],
                Vec::new(),
            )
        });
        let ssrf_hop = mock(ssrf_redirect).await;
        let a_ssrf = flow_activities(&[ssrf_hop.addr], None);
        let mut blocked_hop = input("blob_fetch", None, json!({}));
        blocked_hop.url = Some(ssrf_hop.url("/start"));
        expect_code(run(&a_ssrf, blocked_hop).await, "SSRF_BLOCKED", true);

        let loop_reply: Reply = Arc::new(|_: &Seen| {
            (
                StatusCode::FOUND,
                vec![("location", "/loop".into())],
                Vec::new(),
            )
        });
        let loop_srv = mock(loop_reply).await;
        let a_loop = flow_activities(&[loop_srv.addr], None);
        let mut too_many = input("blob_fetch", None, json!({}));
        too_many.url = Some(loop_srv.url("/loop"));
        expect_code(run(&a_loop, too_many).await, "TOO_MANY_REDIRECTS", true);

        for (status, code, permanent) in [
            (404, "FILE_REMOTE_REJECTED", true),
            (503, "FILE_REMOTE_UNAVAILABLE", false),
        ] {
            let failing: Reply = Arc::new(move |_: &Seen| {
                (
                    StatusCode::from_u16(status).unwrap(),
                    vec![],
                    b"nope".to_vec(),
                )
            });
            let server = mock(failing).await;
            let a = flow_activities(&[server.addr], None);
            let mut fetch = input("blob_fetch", None, json!({}));
            fetch.url = Some(server.url("/x"));
            expect_code(run(&a, fetch).await, code, permanent);
        }
    }

    #[tokio::test]
    async fn blob_fetch_strips_authorization_on_cross_origin_redirect() {
        let target = mock(bytes_reply(
            "application/octet-stream",
            b"redirected-payload".to_vec(),
        ))
        .await;
        let target_url = format!("http://cdn.example:{}/asset.bin", target.addr.port());
        let redirect: Reply = Arc::new(move |_: &Seen| {
            (
                StatusCode::FOUND,
                vec![("location", target_url.clone())],
                Vec::new(),
            )
        });
        let origin = mock(redirect).await;
        let a = flow_activities(&[origin.addr, target.addr], None);

        let mut fetch = input("blob_fetch", None, json!({}));
        fetch.url = Some(format!(
            "http://origin.example:{}/download",
            origin.addr.port()
        ));
        fetch.credential_ref = Some("connect:primary/download".into());

        let fetched = run(&a, fetch).await.unwrap();
        let (reference, _) = blob_ref_from_value("org", &fetched).unwrap();
        let bytes = a.blob_store.get("org", &reference).await.unwrap();
        assert_eq!(bytes.as_ref(), b"redirected-payload");

        let origin_requests = origin.requests();
        assert_eq!(origin_requests.len(), 1);
        assert_eq!(
            origin_requests[0]
                .headers
                .get("authorization")
                .and_then(|value| value.to_str().ok()),
            Some(format!("Bearer {API_KEY}")).as_deref()
        );

        let target_requests = target.requests();
        assert_eq!(target_requests.len(), 1);
        assert!(target_requests[0].headers.get("authorization").is_none());
        assert_eq!(
            target_requests[0]
                .headers
                .get("accept")
                .and_then(|value| value.to_str().ok()),
            Some("*/*")
        );
        for value in target_requests[0].headers.values() {
            assert!(!value.to_str().unwrap_or_default().contains(API_KEY));
        }
        assert!(!fetched.to_string().contains(API_KEY));
    }

    async fn put_target() -> (Mock, FlowActivities) {
        let ok: Reply = Arc::new(|_: &Seen| (StatusCode::CREATED, vec![], b"{}".to_vec()));
        let server = mock(ok).await;
        let a = flow_activities(&[server.addr], None);
        (server, a)
    }

    #[tokio::test]
    async fn blob_put_sends_an_idempotency_key_and_scoped_credential() {
        let (server, a) = put_target().await;
        let mut put = input("blob_put", Some(json!({"id": 1})), json!({}));
        put.url = Some(server.url("/upload"));
        put.credential_ref = Some("connect:primary/upload".into());
        put.idempotency_key = Some("ff:0123456789abcdef".into());
        let result = run(&a, put.clone()).await.unwrap();
        assert_eq!(result["status"], 201);
        assert_eq!(result["bytes"], 8);
        let seen = &server.requests()[0];
        assert_eq!(seen.method, axum::http::Method::PUT);
        assert_eq!(seen.headers["idempotency-key"], "ff:0123456789abcdef");
        assert_eq!(seen.headers["content-type"], "application/json");
        assert_eq!(seen.body, br#"{"id":1}"#);
        assert!(
            seen.headers["authorization"]
                .to_str()
                .unwrap()
                .starts_with("Bearer ")
        );

        let mut missing = put.clone();
        missing.idempotency_key = None;
        expect_code(run(&a, missing).await, "FILE_INVALID_REQUEST", true);
        let mut raw = put.clone();
        raw.credential_ref = Some("sk-live-raw".into());
        expect_code(run(&a, raw).await, "FILE_INVALID_REQUEST", true);
        let mut blocked = put;
        blocked.url = Some("https://192.168.1.10/upload".into());
        expect_code(run(&a, blocked).await, "SSRF_BLOCKED", true);
    }

    #[tokio::test]
    async fn blob_put_reads_only_the_callers_org_blobs() {
        let store: Arc<dyn BlobStore> = Arc::new(InMemoryBlobStore::new());
        let ok: Reply = Arc::new(|_: &Seen| (StatusCode::OK, vec![], Vec::new()));
        let server = mock(ok).await;
        let a = flow_activities(&[server.addr], Some(store.clone()));
        let mut make = input("csv_generate", Some(json!([{"a": 1}])), json!({}));
        make.output_mode = Some("blob".into());
        let reference = run(&a, make).await.unwrap();
        assert_eq!(reference["$blob"]["contentType"], "text/csv");

        let mut put = input("blob_put", Some(reference.clone()), json!({}));
        put.url = Some(server.url("/up"));
        put.idempotency_key = Some("ff:abcdefabcdef".into());
        run(&a, put.clone()).await.unwrap();
        assert_eq!(server.requests()[0].body, b"a\r\n1\r\n");
        assert_eq!(server.requests()[0].headers["content-type"], "text/csv");

        put.org_id = "intruder".into();
        expect_code(run(&a, put).await, "BLOB_NOT_FOUND", true);
        assert_eq!(server.requests().len(), 1);
    }

    #[tokio::test]
    async fn invalid_requests_are_rejected_before_any_work() {
        let a = local();
        expect_code(
            run(&a, input("shell_out", None, json!({}))).await,
            "FILE_INVALID_REQUEST",
            true,
        );
        let mut bad_mode = input("csv_parse", Some(json!("a")), json!({}));
        bad_mode.output_mode = Some("pipe".into());
        expect_code(run(&a, bad_mode).await, "FILE_INVALID_REQUEST", true);
        let mut zero = input("csv_parse", Some(json!("a")), json!({}));
        zero.max_input_bytes = Some(0);
        expect_code(run(&a, zero).await, "FILE_INVALID_REQUEST", true);
        let mut huge = input("csv_parse", Some(json!("a")), json!({}));
        huge.max_output_bytes = Some(BLOB_MAX_BYTES + 1);
        expect_code(run(&a, huge).await, "FILE_INVALID_REQUEST", true);
        expect_code(
            run(&a, input("csv_parse", None, json!({}))).await,
            "FILE_INVALID_REQUEST",
            true,
        );
        let mut bad_org = input("csv_parse", Some(json!("a")), json!({}));
        bad_org.org_id = "../etc".into();
        assert!(run(&a, bad_org).await.is_err());
        let oversized = input("csv_parse", Some(json!("x".repeat(2048))), json!({}));
        let mut capped = oversized;
        capped.max_input_bytes = Some(1024);
        expect_code(run(&a, capped).await, "FILE_LIMIT_EXCEEDED", true);
    }

    #[tokio::test]
    async fn blob_put_is_intercepted_in_shadow_mode_with_zero_outbound_puts() {
        let target = mock(bytes_reply("application/json", b"{\"ok\":true}".to_vec())).await;
        let mut a = flow_activities(&[target.addr], None);
        a.shadow_sink = Some(crate::shadow::ShadowSink::new(None).unwrap());
        let mut put = input("blob_put", Some(json!("hello world")), json!({}));
        put.url = Some(target.url("/upload"));
        put.idempotency_key = Some("put-shadow-key-01".into());
        let out = run(&a, put).await.unwrap();
        assert_eq!(out["shadow"], json!(true));
        assert_eq!(out["bytes"], json!(11));
        assert_eq!(out["idempotencyKey"], json!("put-shadow-key-01"));
        assert!(
            target.requests().is_empty(),
            "shadow mode must perform zero live outbound PUT requests"
        );
    }
}

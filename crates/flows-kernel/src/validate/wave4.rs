use super::{ValidationReport, secrets};
use serde_json::{Map, Value};

pub const REENTRY_COOLDOWN_SECONDS: std::ops::RangeInclusive<i64> = 60..=31_536_000;
pub const BLOB_MAX_BYTES: i64 = 52_428_800;
pub const EMAIL_MAX_ATTACHMENT_BYTES: i64 = 26_214_400;
pub const LLM_MAX_TOKENS: i64 = 128_000;
pub const LLM_MAX_COST_USD: f64 = 50.0;
const MAX_URL_CHARS: usize = 2048;
const MAX_HOST_CHARS: usize = 253;
const MAX_SCHEMA_BYTES: usize = 32_768;
const MAX_SCHEMA_DEPTH: usize = 12;
const MAX_SOURCE_DEPTH: usize = 16;
const MAX_SOURCE_NODES: usize = 4096;
const MAX_CREDENTIAL_REF_TAIL: usize = 161;

const RUN_MODES: [&str; 3] = ["live", "manual", "draft"];
const RESERVED_TLDS: [&str; 3] = ["internal", "local", "localhost"];
const RESERVED_FILENAMES: [&str; 4] = ["CON", "PRN", "AUX", "NUL"];
const SECRET_QUERY_PARAMS: [&str; 16] = [
    "key",
    "api_key",
    "apikey",
    "token",
    "access_token",
    "secret",
    "password",
    "passwd",
    "sig",
    "signature",
    "x-amz-signature",
    "x-amz-credential",
    "x-amz-security-token",
    "x-goog-signature",
    "auth",
    "authorization",
];
const EMAIL_TRIGGER_FIELDS: [&str; 4] = [
    "toAddressPattern",
    "fromAllowlist",
    "includeAttachments",
    "maxAttachmentBytes",
];
const FILE_OPERATIONS: [&str; 8] = [
    "csv_parse",
    "csv_generate",
    "xlsx_parse",
    "xml_parse",
    "pdf_extract_text",
    "json_to_csv",
    "blob_fetch",
    "blob_put",
];
const FILE_OPTION_KEYS: [&str; 6] = [
    "delimiter",
    "sheetName",
    "headers",
    "contentType",
    "filename",
    "maxRows",
];
const LLM_PROVIDERS: [&str; 5] = ["anthropic", "openai", "gemini", "openrouter", "gateway"];
const LLM_KEYS: [&str; 9] = [
    "provider",
    "model",
    "credentialRef",
    "endpointUrl",
    "systemPrompt",
    "maxTokens",
    "maxCostUsd",
    "temperature",
    "responseSchema",
];

pub fn unsafe_char(c: char) -> bool {
    matches!(
        c,
        '\u{0}'..='\u{1f}'
            | '\u{7f}'..='\u{9f}'
            | '\u{feff}'
            | '\u{200b}'..='\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}'
    )
}

fn clean_text(s: &str) -> bool {
    !s.chars().any(unsafe_char)
}

fn clean_token(s: &str) -> bool {
    !s.chars().any(|c| unsafe_char(c) || c.is_whitespace())
}

fn is_expression(value: &Value) -> bool {
    value
        .as_object()
        .is_some_and(|map| map.len() == 1 && map.get("$expr").is_some_and(Value::is_string))
}

fn int_in(value: &Value, min: i64, max: i64) -> bool {
    super::safe_integer_value(value).is_some_and(|n| (min..=max).contains(&n))
}

fn model_name(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && s.len() <= 128
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b':' | b'/' | b'-'))
            && !secrets::contains_secret(s)
    })
}

fn connect_credential_ref(value: &Value, connect_profile_slug: &str) -> bool {
    let Some(reference) = value.as_str() else {
        return false;
    };
    let Some((profile, key)) = reference
        .strip_prefix("connect:")
        .and_then(|rest| rest.split_once('/'))
    else {
        return false;
    };
    let slug = connect_profile_slug.trim();
    reference.len() - "connect:".len() <= MAX_CREDENTIAL_REF_TAIL
        && !slug.is_empty()
        && profile == slug
        && super::valid_connect_secret_key(key)
        && !secrets::contains_secret(reference)
}

fn env_credential_ref(value: &Value) -> bool {
    let Some(reference) = value.as_str() else {
        return false;
    };
    let Some(name) = reference.strip_prefix("env:") else {
        return false;
    };
    (1..=128).contains(&name.len())
        && name
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !secrets::contains_secret(reference)
}

fn dns_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes[bytes.len() - 1].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || *c == b'-')
}

fn public_host(host: &str) -> bool {
    if host.len() > MAX_HOST_CHARS {
        return false;
    }
    let mut labels: Vec<&str> = host.split('.').collect();
    let Some(tld) = labels.pop() else {
        return false;
    };
    !labels.is_empty()
        && labels.iter().all(|label| dns_label(label))
        && dns_label(tld)
        && tld.as_bytes()[0].is_ascii_alphabetic()
        && !RESERVED_TLDS.iter().any(|r| tld.eq_ignore_ascii_case(r))
}

fn url_port(port: &str) -> bool {
    (1..=5).contains(&port.len())
        && !port.starts_with('0')
        && port.bytes().all(|c| c.is_ascii_digit())
        && port.parse::<u16>().is_ok()
}

fn query_valid(query: &str) -> bool {
    query.split('&').all(|param| {
        let name = param.split_once('=').map_or(param, |(name, _)| name);
        (1..=64).contains(&name.len())
            && name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
            && !SECRET_QUERY_PARAMS
                .iter()
                .any(|secret| name.eq_ignore_ascii_case(secret))
    })
}

pub fn https_url(s: &str) -> bool {
    if s.len() > MAX_URL_CHARS || !s.bytes().all(|c| matches!(c, b'!'..=b'~')) {
        return false;
    }
    if s.contains(['\\', '#']) {
        return false;
    }
    let Some(rest) = s.strip_prefix("https://") else {
        return false;
    };
    let (authority, tail) = rest
        .find(['/', '?'])
        .map_or((rest, ""), |i| rest.split_at(i));
    let (host, port) = authority
        .split_once(':')
        .map_or((authority, None), |(host, port)| (host, Some(port)));
    if !public_host(host) || port.is_some_and(|p| !url_port(p)) {
        return false;
    }
    tail.split_once('?')
        .is_none_or(|(_, query)| query_valid(query))
}

fn mime_token(s: &str) -> bool {
    let part = |p: &str| {
        (1..=127).contains(&p.len())
            && p.starts_with(|c: char| c.is_ascii_alphanumeric())
            && p.bytes().all(|c| {
                c.is_ascii_alphanumeric()
                    || matches!(
                        c,
                        b'!' | b'#' | b'$' | b'&' | b'^' | b'_' | b'.' | b'+' | b'-'
                    )
            })
    };
    s.len() <= 128 && s.split_once('/').is_some_and(|(a, b)| part(a) && part(b))
}

fn safe_filename(s: &str) -> bool {
    let edge = |c: char| c.is_whitespace() || c == '.';
    let stem = s.split('.').next().unwrap_or("").trim_end();
    (1..=255).contains(&s.chars().count())
        && !s
            .chars()
            .any(|c| unsafe_char(c) || matches!(c, '/' | '\\' | ':'))
        && !s.starts_with(edge)
        && !s.ends_with(edge)
        && !RESERVED_FILENAMES
            .iter()
            .any(|name| stem.eq_ignore_ascii_case(name))
        && !is_numbered_device(stem.as_bytes())
}

fn is_numbered_device(stem: &[u8]) -> bool {
    stem.len() == 4
        && (stem[..3].eq_ignore_ascii_case(b"COM") || stem[..3].eq_ignore_ascii_case(b"LPT"))
        && matches!(stem[3], b'1'..=b'9')
}

pub fn blob_ref_valid(value: &Value) -> bool {
    let Some(inner) = value
        .as_object()
        .filter(|map| map.len() == 1)
        .and_then(|map| map.get("$blob"))
        .and_then(Value::as_object)
    else {
        return false;
    };
    inner
        .keys()
        .all(|k| matches!(k.as_str(), "sha256" | "contentType" | "bytes" | "filename"))
        && inner
            .get("sha256")
            .and_then(Value::as_str)
            .is_some_and(|h| {
                h.len() == 64 && h.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
            })
        && inner
            .get("contentType")
            .and_then(Value::as_str)
            .is_some_and(mime_token)
        && inner
            .get("bytes")
            .is_some_and(|n| int_in(n, 0, BLOB_MAX_BYTES))
        && inner
            .get("filename")
            .is_none_or(|f| f.as_str().is_some_and(safe_filename))
}

fn source_valid(value: &Value, depth: usize, budget: &mut usize) -> bool {
    if depth > MAX_SOURCE_DEPTH || *budget == 0 {
        return false;
    }
    *budget -= 1;
    match value {
        Value::Object(map) if map.contains_key("$blob") => blob_ref_valid(value),
        Value::Object(map) if map.contains_key("$expr") => is_expression(value),
        Value::Object(map) => map.values().all(|v| source_valid(v, depth + 1, budget)),
        Value::Array(items) => items.iter().all(|v| source_valid(v, depth + 1, budget)),
        _ => true,
    }
}

pub fn reentry_policy_valid(value: &Value) -> bool {
    match value {
        Value::String(s) => matches!(s.as_str(), "always" | "once"),
        Value::Object(map) => {
            map.len() == 2
                && map.get("kind").and_then(Value::as_str) == Some("cooldown")
                && map.get("seconds").is_some_and(|n| {
                    int_in(
                        n,
                        *REENTRY_COOLDOWN_SECONDS.start(),
                        *REENTRY_COOLDOWN_SECONDS.end(),
                    )
                })
        }
        _ => false,
    }
}

pub fn check_reentry_policy(trigger: &Value, id: Option<&str>, report: &mut ValidationReport) {
    if let Some(policy) = trigger.get("reentryPolicy")
        && !reentry_policy_valid(policy)
    {
        report.error(
            "INVALID_REENTRY_POLICY",
            "trigger.reentryPolicy",
            id,
            "reentryPolicy must be always, once, or {kind: cooldown, seconds: 60..=31536000}.",
        );
    }
}

pub fn check_run_mode(node: &Value, base: &str, id: Option<&str>, report: &mut ValidationReport) {
    if let Some(mode) = node.get("runMode")
        && !mode.as_str().is_some_and(|m| RUN_MODES.contains(&m))
    {
        report.error(
            "INVALID_RUN_MODE",
            &format!("{base}.runMode"),
            id,
            "runMode must be live, manual, or draft.",
        );
    }
}

pub fn check_email_trigger(
    trigger: &Value,
    is_email: bool,
    id: Option<&str>,
    report: &mut ValidationReport,
) {
    let mut reject = |field: &str, message: &str| {
        report.error(
            "INVALID_EMAIL_TRIGGER",
            &format!("trigger.{field}"),
            id,
            message,
        );
    };
    if !is_email {
        for field in EMAIL_TRIGGER_FIELDS {
            if trigger.get(field).is_some() {
                reject(
                    field,
                    "Email trigger fields are only valid on email triggers.",
                );
            }
        }
        return;
    }
    let address = |s: &str| (1..=254).contains(&s.chars().count()) && clean_token(s);
    if let Some(pattern) = trigger.get("toAddressPattern")
        && !pattern.as_str().is_some_and(address)
    {
        reject(
            "toAddressPattern",
            "toAddressPattern must be 1..=254 characters without whitespace.",
        );
    }
    if let Some(list) = trigger.get("fromAllowlist")
        && !list.as_array().is_some_and(|items| {
            (1..=100).contains(&items.len())
                && items
                    .iter()
                    .all(|item| item.as_str().is_some_and(|s| address(s) && s.contains('@')))
        })
    {
        reject(
            "fromAllowlist",
            "fromAllowlist must hold 1..=100 addresses or @domain entries.",
        );
    }
    if trigger
        .get("includeAttachments")
        .is_some_and(|v| !v.is_boolean())
    {
        reject(
            "includeAttachments",
            "includeAttachments must be a boolean.",
        );
    }
    if trigger
        .get("maxAttachmentBytes")
        .is_some_and(|v| !int_in(v, 1, EMAIL_MAX_ATTACHMENT_BYTES))
    {
        reject(
            "maxAttachmentBytes",
            "maxAttachmentBytes must be an integer between 1 and 26214400.",
        );
    }
}

fn option_valid(key: &str, value: &Value) -> bool {
    if is_expression(value) {
        return true;
    }
    let text = |min: usize, max: usize| {
        value
            .as_str()
            .is_some_and(|s| (min..=max).contains(&s.chars().count()) && clean_text(s))
    };
    match key {
        "delimiter" => text(1, 1),
        "sheetName" => text(1, 64),
        "headers" => {
            value.is_boolean()
                || value.as_array().is_some_and(|items| {
                    items.len() <= 256
                        && items.iter().all(|h| {
                            h.as_str().is_some_and(|s| {
                                (1..=128).contains(&s.chars().count()) && clean_text(s)
                            })
                        })
                })
        }
        "contentType" => value.as_str().is_some_and(mime_token),
        "filename" => value.as_str().is_some_and(safe_filename),
        "maxRows" => int_in(value, 1, 1_000_000),
        _ => false,
    }
}

pub fn check_file_transform(
    node: &Value,
    base: &str,
    id: Option<&str>,
    connect_profile_slug: &str,
    report: &mut ValidationReport,
) {
    let mut reject = |field: &str, message: &str| {
        report.error(
            "INVALID_FILE_TRANSFORM",
            &format!("{base}.{field}"),
            id,
            message,
        );
    };
    let operation = node.get("operation").and_then(Value::as_str);
    if !operation.is_some_and(|op| FILE_OPERATIONS.contains(&op)) {
        reject(
            "operation",
            "Expected a supported file_transform operation.",
        );
    }
    let remote = matches!(operation, Some("blob_fetch" | "blob_put"));
    let source = node.get("source");
    let url = node.get("url");
    let source_needed = operation != Some("blob_fetch");
    let mut source_budget = MAX_SOURCE_NODES;
    match source {
        None if source_needed => reject("source", "source is required."),
        Some(_) if !source_needed => reject("source", "blob_fetch reads from url, not source."),
        Some(value) if value.is_null() || !source_valid(value, 0, &mut source_budget) => {
            reject(
                "source",
                "source must be a value, one $expr, or a valid $blob reference.",
            );
        }
        _ => {}
    }
    match url {
        None if remote => reject("url", "url is required for blob_fetch and blob_put."),
        Some(_) if !remote => reject("url", "url is only valid for blob_fetch and blob_put."),
        Some(value) if !(is_expression(value) || value.as_str().is_some_and(https_url)) => {
            reject(
                "url",
                "url must be a public https URL without credentials or secret query parameters, or one $expr.",
            );
        }
        _ => {}
    }
    if let Some(cred) = node.get("credentialRef") {
        if !remote {
            reject(
                "credentialRef",
                "credentialRef is only valid for blob_fetch and blob_put.",
            );
        } else if !connect_credential_ref(cred, connect_profile_slug) {
            reject(
                "credentialRef",
                "credentialRef must be connect:<tenant.connectProfileSlug>/<key>, never a raw credential.",
            );
        }
    }
    if let Some(options) = node.get("options") {
        match options.as_object() {
            Some(map)
                if map
                    .iter()
                    .all(|(k, v)| FILE_OPTION_KEYS.contains(&k.as_str()) && option_valid(k, v)) => {
            }
            _ => reject(
                "options",
                "options accepts only delimiter, sheetName, headers, contentType, filename and maxRows with valid values.",
            ),
        }
    }
    if node
        .get("outputMode")
        .is_some_and(|m| !matches!(m.as_str(), Some("json" | "blob")))
    {
        reject("outputMode", "outputMode must be json or blob.");
    }
    for field in ["maxInputBytes", "maxOutputBytes"] {
        if node
            .get(field)
            .is_some_and(|v| !int_in(v, 1, BLOB_MAX_BYTES))
        {
            reject(field, "Expected an integer between 1 and 52428800.");
        }
    }
}

fn depth_bounded(value: &Value, depth: usize) -> bool {
    if depth > MAX_SCHEMA_DEPTH {
        return false;
    }
    match value {
        Value::Array(items) => items.iter().all(|item| depth_bounded(item, depth + 1)),
        Value::Object(map) => map.values().all(|child| depth_bounded(child, depth + 1)),
        _ => true,
    }
}

fn response_schema_valid(schema: &Value, allow_legacy_patterns: bool) -> bool {
    depth_bounded(schema, 0)
        && serde_json::to_vec(schema).is_ok_and(|bytes| bytes.len() <= MAX_SCHEMA_BYTES)
        && super::valid_form_input_schema(schema, 0, allow_legacy_patterns)
}

fn finite_in(value: &Value, lo: f64, hi: f64, lo_open: bool) -> bool {
    value
        .as_f64()
        .is_some_and(|n| n.is_finite() && n <= hi && if lo_open { n > lo } else { n >= lo })
}

fn llm_fields_invalid(
    llm: &Map<String, Value>,
    connect_profile_slug: &str,
    allow_legacy_patterns: bool,
    min_tokens: i64,
    require_credential_ref: bool,
) -> Vec<&'static str> {
    let mut bad = vec![];
    let provider = llm.get("provider").and_then(Value::as_str);
    if !provider.is_some_and(|p| LLM_PROVIDERS.contains(&p)) {
        bad.push("provider");
    }
    if !llm.get("model").is_some_and(model_name) {
        bad.push("model");
    }
    let cred_ok = match llm.get("credentialRef") {
        Some(v) => connect_credential_ref(v, connect_profile_slug) || env_credential_ref(v),
        None => !require_credential_ref,
    };
    if !cred_ok {
        bad.push("credentialRef");
    }
    let endpoint = llm.get("endpointUrl");
    let endpoint_ok = match (provider == Some("gateway"), endpoint) {
        (true, Some(url)) => url.as_str().is_some_and(https_url),
        (true, None) => false,
        (false, endpoint) => endpoint.is_none(),
    };
    if !endpoint_ok {
        bad.push("endpointUrl");
    }
    if llm
        .get("systemPrompt")
        .is_some_and(|p| !p.as_str().is_some_and(|s| s.chars().count() <= 16_000))
    {
        bad.push("systemPrompt");
    }
    if llm
        .get("maxTokens")
        .is_some_and(|v| !int_in(v, min_tokens, LLM_MAX_TOKENS))
    {
        bad.push("maxTokens");
    }
    if llm
        .get("maxCostUsd")
        .is_some_and(|v| !finite_in(v, 0.0, LLM_MAX_COST_USD, true))
    {
        bad.push("maxCostUsd");
    }
    if llm
        .get("temperature")
        .is_some_and(|v| !finite_in(v, 0.0, 2.0, false))
    {
        bad.push("temperature");
    }
    if llm
        .get("responseSchema")
        .is_some_and(|v| !response_schema_valid(v, allow_legacy_patterns))
    {
        bad.push("responseSchema");
    }
    bad
}

const LLM_NODE_FORBIDDEN_KEYS: [&str; 6] = [
    "allowedTools",
    "mutationPolicy",
    "allowGovernedWrites",
    "warrantRef",
    "warrant",
    "warrants",
];

fn llm_instruction_valid(
    value: &Value,
    allow_legacy_approvals: bool,
    allow_legacy_whitespace: bool,
) -> bool {
    super::agent_loop_text(
        value,
        super::AGENT_LOOP_MAX_INSTRUCTION_CHARS,
        allow_legacy_approvals,
        allow_legacy_whitespace,
    )
}

fn standalone_system_valid(val: &Value) -> bool {
    if let Some(s) = val.as_str() {
        return s.chars().count() <= 16_000;
    }
    val.as_object().is_some_and(|m| {
        m.len() == 1
            && m.get("$expr")
                .and_then(Value::as_str)
                .is_some_and(|expr| !expr.trim().is_empty())
    })
}

#[allow(clippy::too_many_arguments)]
fn check_standalone_llm_node(
    node: &Value,
    base: &str,
    id: Option<&str>,
    connect_profile_slug: &str,
    allow_legacy_patterns: bool,
    allow_legacy_approvals: bool,
    allow_legacy_whitespace: bool,
    report: &mut ValidationReport,
) {
    let Some(obj) = node.as_object() else {
        return;
    };
    for forbidden in LLM_NODE_FORBIDDEN_KEYS {
        if obj.contains_key(forbidden) {
            report.error(
                "INVALID_LLM_CONFIG",
                &format!("{base}.{forbidden}"),
                id,
                "LLM nodes are pure generation and do not accept tool or warrant fields.",
            );
        }
    }
    if !obj
        .get("instructions")
        .is_some_and(|v| llm_instruction_valid(v, allow_legacy_approvals, allow_legacy_whitespace))
    {
        report.error(
            "INVALID_LLM_CONFIG",
            &format!("{base}.instructions"),
            id,
            "Expected non-empty instructions of at most 16000 characters or one $expr.",
        );
    }
    if let Some(schema) = obj.get("outputSchema")
        && !response_schema_valid(schema, allow_legacy_patterns)
    {
        let message = super::find_schema_pattern_issue(schema, 0, "", allow_legacy_patterns)
            .map(|issue| super::format_schema_pattern_issue(&issue))
            .unwrap_or_else(|| "Invalid outputSchema on llm node.".to_string());
        report.error(
            "INVALID_LLM_CONFIG",
            &format!("{base}.outputSchema"),
            id,
            &message,
        );
    }
    if let Some(timeout) = obj.get("timeoutMs")
        && !int_in(
            timeout,
            *super::AGENT_LOOP_TIMEOUT_MS.start(),
            *super::AGENT_LOOP_TIMEOUT_MS.end(),
        )
    {
        report.error(
            "INVALID_LLM_CONFIG",
            &format!("{base}.timeoutMs"),
            id,
            "Expected an integer timeout from 1000 to 300000 milliseconds.",
        );
    }
    if obj.contains_key("system") && obj.contains_key("systemPrompt") {
        report.error(
            "INVALID_LLM_CONFIG",
            &format!("{base}.system"),
            id,
            "Set system or systemPrompt, never both.",
        );
    }
    if obj.contains_key("baseUrl") && obj.contains_key("endpointUrl") {
        report.error(
            "INVALID_LLM_CONFIG",
            &format!("{base}.baseUrl"),
            id,
            "Set baseUrl or endpointUrl, never both.",
        );
    }
    if obj.contains_key("outputSchema") && obj.contains_key("responseSchema") {
        report.error(
            "INVALID_LLM_CONFIG",
            &format!("{base}.outputSchema"),
            id,
            "Set outputSchema or responseSchema, never both.",
        );
    }

    if let Some(llm) = obj.get("llm") {
        let path = format!("{base}.llm");
        let Some(map) = llm.as_object() else {
            report.error("INVALID_LLM_CONFIG", &path, id, "llm must be an object.");
            return;
        };
        if map
            .keys()
            .any(|key| !LLM_KEYS.contains(&key.as_str()) && key != "baseUrl" && key != "system")
        {
            report.error(
                "INVALID_LLM_CONFIG",
                &path,
                id,
                "llm contains an unsupported key.",
            );
        }
        if map.contains_key("system") && map.contains_key("systemPrompt") {
            report.error(
                "INVALID_LLM_CONFIG",
                &format!("{path}.system"),
                id,
                "Set system or systemPrompt, never both.",
            );
        }
        if map.contains_key("baseUrl") && map.contains_key("endpointUrl") {
            report.error(
                "INVALID_LLM_CONFIG",
                &format!("{path}.baseUrl"),
                id,
                "Set baseUrl or endpointUrl, never both.",
            );
        }
        let mut normalized = map.clone();
        let used_nested_base_url =
            !normalized.contains_key("endpointUrl") && normalized.contains_key("baseUrl");
        if used_nested_base_url && let Some(val) = normalized.remove("baseUrl") {
            normalized.insert("endpointUrl".to_owned(), val);
        }
        let used_nested_system =
            !normalized.contains_key("systemPrompt") && normalized.contains_key("system");
        if used_nested_system && let Some(val) = normalized.remove("system") {
            normalized.insert("systemPrompt".to_owned(), val);
        }
        if normalized
            .get("systemPrompt")
            .is_some_and(|v| v.is_object() && standalone_system_valid(v))
        {
            normalized.remove("systemPrompt");
        }
        for field in llm_fields_invalid(
            &normalized,
            connect_profile_slug,
            allow_legacy_patterns,
            1,
            false,
        ) {
            let reported = if field == "endpointUrl" && used_nested_base_url {
                "baseUrl"
            } else if field == "systemPrompt" && used_nested_system {
                "system"
            } else {
                field
            };
            let message = if field == "responseSchema"
                && let Some(schema) = normalized.get("responseSchema")
                && let Some(issue) =
                    super::find_schema_pattern_issue(schema, 0, "", allow_legacy_patterns)
            {
                super::format_schema_pattern_issue(&issue)
            } else {
                "Invalid or missing llm field. credentialRef must be connect:<tenant.connectProfileSlug>/<key> or env:<NAME>, never a raw API key.".to_string()
            };
            report.error(
                "INVALID_LLM_CONFIG",
                &format!("{path}.{reported}"),
                id,
                &message,
            );
        }
        for field in [
            "provider",
            "model",
            "credentialRef",
            "endpointUrl",
            "baseUrl",
        ] {
            if obj.contains_key(field) {
                report.error(
                    "INVALID_LLM_CONFIG",
                    &format!("{base}.{field}"),
                    id,
                    "Set provider, model, credentialRef, and endpointUrl/baseUrl either inside llm or at the top level, never both.",
                );
            }
        }
        for (top_field, llm_field) in [
            ("maxTokens", "maxTokens"),
            ("temperature", "temperature"),
            ("maxCostUsd", "maxCostUsd"),
            ("responseSchema", "responseSchema"),
            ("outputSchema", "responseSchema"),
            ("systemPrompt", "systemPrompt"),
            ("system", "systemPrompt"),
        ] {
            if let Some(val) = obj.get(top_field) {
                if map.contains_key(llm_field)
                    || (llm_field == "systemPrompt" && map.contains_key("system"))
                {
                    report.error(
                        "INVALID_LLM_CONFIG",
                        &format!("{base}.{top_field}"),
                        id,
                        "Set optional LLM parameters either on the llm node or inside llm, never both.",
                    );
                    continue;
                }
                let ok = match top_field {
                    "maxTokens" => int_in(val, 1, LLM_MAX_TOKENS),
                    "temperature" => finite_in(val, 0.0, 2.0, false),
                    "maxCostUsd" => finite_in(val, 0.0, LLM_MAX_COST_USD, true),
                    "system" | "systemPrompt" => standalone_system_valid(val),
                    "responseSchema" | "outputSchema" => {
                        response_schema_valid(val, allow_legacy_patterns)
                    }
                    _ => true,
                };
                if !ok {
                    let message = if matches!(top_field, "responseSchema" | "outputSchema")
                        && let Some(issue) =
                            super::find_schema_pattern_issue(val, 0, "", allow_legacy_patterns)
                    {
                        super::format_schema_pattern_issue(&issue)
                    } else {
                        "Invalid LLM parameter on llm node.".to_string()
                    };
                    report.error(
                        "INVALID_LLM_CONFIG",
                        &format!("{base}.{top_field}"),
                        id,
                        &message,
                    );
                }
            }
        }
        return;
    }

    let mut synthetic = Map::new();
    for key in LLM_KEYS {
        if let Some(val) = obj.get(key) {
            synthetic.insert(key.to_owned(), val.clone());
        }
    }
    let used_system_alias = !obj.contains_key("systemPrompt") && obj.contains_key("system");
    if used_system_alias && let Some(val) = obj.get("system") {
        synthetic.insert("systemPrompt".to_owned(), val.clone());
    }
    if synthetic
        .get("systemPrompt")
        .is_some_and(|v| v.is_object() && standalone_system_valid(v))
    {
        synthetic.remove("systemPrompt");
    }
    let used_base_url_alias = !obj.contains_key("endpointUrl") && obj.contains_key("baseUrl");
    if used_base_url_alias && let Some(val) = obj.get("baseUrl") {
        synthetic.insert("endpointUrl".to_owned(), val.clone());
    }
    for field in llm_fields_invalid(
        &synthetic,
        connect_profile_slug,
        allow_legacy_patterns,
        1,
        false,
    ) {
        let reported_field = if field == "systemPrompt" && used_system_alias {
            "system"
        } else if field == "endpointUrl" && used_base_url_alias {
            "baseUrl"
        } else {
            field
        };
        let message = if field == "responseSchema"
            && let Some(schema) = synthetic.get("responseSchema")
            && let Some(issue) =
                super::find_schema_pattern_issue(schema, 0, "", allow_legacy_patterns)
        {
            super::format_schema_pattern_issue(&issue)
        } else {
            "Invalid or missing llm field. credentialRef must be connect:<tenant.connectProfileSlug>/<key> or env:<NAME>, never a raw API key.".to_string()
        };
        report.error(
            "INVALID_LLM_CONFIG",
            &format!("{base}.{reported_field}"),
            id,
            &message,
        );
    }
}

fn native_llm_blocked_by_governance(node: &Value) -> bool {
    let Some(map) = node.as_object() else {
        return false;
    };
    map.get("allowGovernedWrites") == Some(&Value::Bool(true))
        || map.contains_key("warrantRef")
        || map.contains_key("warrant")
        || map
            .get("warrants")
            .and_then(Value::as_object)
            .is_some_and(|pins| !pins.is_empty())
        || map.get("mutationPolicy").and_then(Value::as_str) == Some("warrant_required")
        || map
            .get("sideEffects")
            .and_then(Value::as_str)
            .is_some_and(|s| s != "none")
}

#[allow(clippy::too_many_arguments)]
pub fn check_llm(
    node: &Value,
    base: &str,
    id: Option<&str>,
    connect_profile_slug: &str,
    allow_legacy_patterns: bool,
    allow_legacy_approvals: bool,
    allow_legacy_whitespace: bool,
    report: &mut ValidationReport,
) {
    let node_type = node.get("type").and_then(Value::as_str);
    if node_type == Some("llm") {
        check_standalone_llm_node(
            node,
            base,
            id,
            connect_profile_slug,
            allow_legacy_patterns,
            allow_legacy_approvals,
            allow_legacy_whitespace,
            report,
        );
        return;
    }
    let Some(llm) = node.get("llm") else {
        return;
    };
    let path = format!("{base}.llm");
    if !matches!(node_type, Some("agent" | "agent_loop")) {
        report.error(
            "INVALID_LLM_CONFIG",
            &path,
            id,
            "llm is only valid on agent, agent_loop, and llm nodes.",
        );
        return;
    }
    if !allow_legacy_approvals && native_llm_blocked_by_governance(node) {
        report.error(
            "LLM_NATIVE_TOOLS_UNSUPPORTED",
            &path,
            id,
            "Native llm configuration cannot be combined with governed writes, warrants, or non-read-only sideEffects on agent or agent_loop steps; remove llm so execution routes through the governed agent worker.",
        );
    }
    let Some(map) = llm.as_object() else {
        report.error("INVALID_LLM_CONFIG", &path, id, "llm must be an object.");
        return;
    };
    if map.keys().any(|key| !LLM_KEYS.contains(&key.as_str())) {
        report.error(
            "INVALID_LLM_CONFIG",
            &path,
            id,
            "llm contains an unsupported key.",
        );
    }
    let min_tokens = if node_type == Some("agent_loop") {
        *super::AGENT_LOOP_TOKENS.start()
    } else {
        1
    };
    for field in llm_fields_invalid(
        map,
        connect_profile_slug,
        allow_legacy_patterns,
        min_tokens,
        true,
    ) {
        let message = if field == "responseSchema"
            && let Some(schema) = map.get("responseSchema")
            && let Some(issue) =
                super::find_schema_pattern_issue(schema, 0, "", allow_legacy_patterns)
        {
            super::format_schema_pattern_issue(&issue)
        } else if field == "maxTokens" && node_type == Some("agent_loop") {
            format!("Expected an integer token budget from {min_tokens} to {LLM_MAX_TOKENS}.")
        } else {
            "Invalid or missing llm field. credentialRef must be connect:<tenant.connectProfileSlug>/<key> or env:<NAME>, never a raw API key.".to_string()
        };
        report.error(
            "INVALID_LLM_CONFIG",
            &format!("{path}.{field}"),
            id,
            &message,
        );
    }
    if node_type == Some("agent_loop") {
        for field in ["maxTokens", "temperature"] {
            if map.contains_key(field) && node.get(field).is_some() {
                report.error(
                    "INVALID_LLM_CONFIG",
                    &format!("{path}.{field}"),
                    id,
                    "Set maxTokens and temperature on the agent_loop or on llm, never both.",
                );
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn check_node(
    node: &Value,
    base: &str,
    id: Option<&str>,
    connect_profile_slug: &str,
    allow_legacy_patterns: bool,
    allow_legacy_approvals: bool,
    allow_legacy_whitespace: bool,
    report: &mut ValidationReport,
) {
    check_run_mode(node, base, id, report);
    if node.get("type").and_then(Value::as_str) == Some("file_transform") {
        check_file_transform(node, base, id, connect_profile_slug, report);
    }
    check_llm(
        node,
        base,
        id,
        connect_profile_slug,
        allow_legacy_patterns,
        allow_legacy_approvals,
        allow_legacy_whitespace,
        report,
    );
}

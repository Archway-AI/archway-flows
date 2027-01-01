//! Flow Definition v1. The envelope is closed. Node payloads are extensible,
//! and JSON-valued templates may contain literals and nested $expr leaves.
use crate::filter::FilterNode;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub type Config = Map<String, Value>;

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() <= 63
        && !matches!(id, "__proto__" | "prototype" | "constructor")
        && id.starts_with(|c: char| c.is_ascii_lowercase() || c == '_')
        && id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FlowDefinitionV1 {
    pub schema: String,
    pub slug: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub tenant: Tenant,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_flow_slug: Option<String>,
    pub trigger: TriggerSpec,
    pub nodes: Vec<NodeSpec>,
    pub edges: Vec<EdgeSpec>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pin_data: Option<Config>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ui: Option<Config>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Tenant {
    pub connect_profile_slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub consent_policy: Option<ConsentPolicy>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConsentPolicy {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancel_on_withdrawal: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "std::collections::BTreeMap<String, String>")]
pub struct Expression {
    #[serde(rename = "$expr")]
    pub source: String,
}

// Serde also accepts positional arrays for ordinary structs. Require a map
// here so ["steps.next"] cannot masquerade as an inspected $expr object.
impl TryFrom<std::collections::BTreeMap<String, String>> for Expression {
    type Error = &'static str;

    fn try_from(
        mut fields: std::collections::BTreeMap<String, String>,
    ) -> Result<Self, Self::Error> {
        if fields.len() == 1
            && let Some(source) = fields.remove("$expr")
        {
            return Ok(Self { source });
        }
        Err("expected a single $expr key")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ExprOrString {
    String(String),
    Expr(Expression),
}

impl ExprOrString {
    pub fn as_str(&self) -> &str {
        match self {
            Self::String(s) => s,
            Self::Expr(expr) => &expr.source,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TriggerType {
    ConnectionsEvent,
    Webhook,
    Schedule,
    Manual,
    Subflow,
    McpTool,
    Poll,
    Form,
    Chat,
    Email,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerSpec {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: TriggerType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<ExprOrString>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter: Option<FilterNode>,
    #[serde(flatten)]
    pub extra: Config,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SideEffects {
    None,
    Idempotent,
    NonIdempotent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MergeMode {
    WaitAllReachable,
    FirstCompleted,
    NOf,
    JoinByKey,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryPolicy {
    pub max_attempts: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_interval_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backoff_coefficient: Option<serde_json::Number>,
    #[serde(flatten)]
    pub extra: Config,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OnErrorStrategy {
    Fail,
    Continue,
    Route,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OnErrorPolicy {
    pub strategy: OnErrorStrategy,
    #[serde(flatten)]
    pub extra: Config,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeSpec {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub side_effects: Option<SideEffects>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<ExprOrString>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry: Option<RetryPolicy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on_error: Option<OnErrorPolicy>,
    #[serde(flatten)]
    pub kind: NodeKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Condition {
    Filter(FilterNode),
    Expr(Expression),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SwitchCase {
    #[serde(alias = "name")]
    pub port: String,
    #[serde(alias = "when", skip_serializing_if = "Option::is_none")]
    pub condition: Option<Condition>,
    #[serde(flatten)]
    pub extra: Config,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ParallelBranch {
    Name(String),
    Named {
        #[serde(alias = "port")]
        name: String,
        #[serde(flatten)]
        extra: Config,
    },
}
impl ParallelBranch {
    pub fn name(&self) -> &str {
        match self {
            Self::Name(name) | Self::Named { name, .. } => name,
        }
    }
}

fn deserialize_present_json<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum NodeKind {
    Branch {
        condition: Condition,
        #[serde(flatten)]
        extra: Config,
    },
    Switch {
        cases: Vec<SwitchCase>,
        #[serde(flatten)]
        extra: Config,
    },
    ConnectTool {
        tool: String,
        schema_hash: String,
        #[serde(
            default,
            deserialize_with = "deserialize_present_json",
            skip_serializing_if = "Option::is_none"
        )]
        args: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        warrant_ref: Option<ExprOrString>,
        #[serde(flatten)]
        extra: Config,
    },
    Query {
        #[serde(skip_serializing_if = "Option::is_none")]
        tool: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        schema_hash: Option<String>,
        #[serde(
            default,
            deserialize_with = "deserialize_present_json",
            skip_serializing_if = "Option::is_none"
        )]
        args: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        entity: Option<String>,
        #[serde(flatten)]
        extra: Config,
    },
    RefreshEntity {
        #[serde(skip_serializing_if = "Option::is_none")]
        tool: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        schema_hash: Option<String>,
        #[serde(
            default,
            deserialize_with = "deserialize_present_json",
            skip_serializing_if = "Option::is_none"
        )]
        args: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        entity: Option<String>,
        #[serde(flatten)]
        extra: Config,
    },
    Approval {
        #[serde(skip_serializing_if = "Option::is_none")]
        ledger_action: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        risk: Option<String>,
        #[serde(
            default,
            deserialize_with = "deserialize_present_json",
            skip_serializing_if = "Option::is_none"
        )]
        target: Option<Value>,
        #[serde(
            default,
            deserialize_with = "deserialize_present_json",
            skip_serializing_if = "Option::is_none"
        )]
        subject: Option<Value>,
        #[serde(
            default,
            deserialize_with = "deserialize_present_json",
            skip_serializing_if = "Option::is_none"
        )]
        amount_cents: Option<Value>,
        #[serde(
            default,
            deserialize_with = "deserialize_present_json",
            skip_serializing_if = "Option::is_none"
        )]
        currency: Option<Value>,
        #[serde(
            default,
            deserialize_with = "deserialize_present_json",
            skip_serializing_if = "Option::is_none"
        )]
        input: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        expires_in_sec: Option<u64>,
        #[serde(flatten)]
        extra: Config,
    },
    Wait(Config),
    HoldUntil {
        #[serde(skip_serializing_if = "Option::is_none")]
        filter: Option<FilterNode>,
        #[serde(flatten)]
        extra: Config,
    },
    Transform {
        #[serde(
            default,
            deserialize_with = "deserialize_present_json",
            skip_serializing_if = "Option::is_none"
        )]
        output: Option<Value>,
        #[serde(flatten)]
        extra: Config,
    },
    SplitOut(Config),
    Aggregate(Config),
    Sort(Config),
    Limit(Config),
    Dedupe(Config),
    CompareDatasets(Config),
    HttpRequest {
        #[serde(
            default,
            deserialize_with = "deserialize_present_json",
            skip_serializing_if = "Option::is_none"
        )]
        headers: Option<Value>,
        #[serde(
            default,
            deserialize_with = "deserialize_present_json",
            skip_serializing_if = "Option::is_none"
        )]
        body: Option<Value>,
        #[serde(flatten)]
        extra: Config,
    },
    ForEach {
        #[serde(skip_serializing_if = "Option::is_none")]
        body: Option<InlineBody>,
        #[serde(flatten)]
        extra: Config,
    },
    Parallel {
        #[serde(skip_serializing_if = "Option::is_none")]
        branches: Option<Vec<ParallelBranch>>,
        #[serde(flatten)]
        extra: Config,
    },
    Merge {
        mode: MergeMode,
        #[serde(skip_serializing_if = "Option::is_none")]
        n: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        join_key: Option<ExprOrString>,
        #[serde(flatten)]
        extra: Config,
    },
    Subflow(Config),
    Code(Config),
    Agent {
        allowed_tools: Vec<String>,
        max_steps: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        timeout_sec: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        timeout: Option<u64>,
        output_schema: Config,
        #[serde(flatten)]
        extra: Config,
    },
    AgentLoop(Config),
    Llm(Config),
    FileTransform(Config),
    Cli {
        runner_queue: String,
        risk: String,
        #[serde(flatten)]
        extra: Config,
    },
    RespondToWebhook(Config),
    StopAndError(Config),
    Noop(Config),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum InlineBody {
    Sequence(Vec<NodeSpec>),
    Graph {
        nodes: Vec<NodeSpec>,
        #[serde(skip_serializing_if = "Option::is_none")]
        edges: Option<Vec<EdgeSpec>>,
        #[serde(flatten)]
        extra: Config,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EdgeSpec {
    pub from: String,
    pub port: String,
    pub to: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extension_fields_and_null_templates_roundtrip() {
        for raw in [
            json!({"id":"a","type":"http_request","headers":{"X":{"$expr":"vars.x"}},"body":null}),
            json!({"id":"a","type":"code","input":[true,42],"language":"wasm"}),
            json!({"id":"a","type":"merge","mode":"n_of","n":2}),
            json!({"id":"a","type":"for_each","body":[{"id":"b","type":"noop"}]}),
            json!({"id":"a","type":"agent_loop","instructions":{"$expr":"trigger.goal"},
                "allowedTools":["orders.lookup"],"maxTurns":4,"maxTokens":4096,"timeoutMs":60000}),
        ] {
            let node: NodeSpec = serde_json::from_value(raw.clone()).unwrap();
            assert_eq!(serde_json::to_value(node).unwrap(), raw);
        }
    }

    #[test]
    fn trigger_types() {
        for kind in [
            "connections_event",
            "webhook",
            "schedule",
            "manual",
            "subflow",
            "mcp_tool",
            "poll",
            "form",
            "chat",
            "email",
        ] {
            let raw = json!({"id":"start","type":kind,"custom":123});
            let trigger: TriggerSpec = serde_json::from_value(raw.clone()).unwrap();
            assert_eq!(serde_json::to_value(trigger).unwrap(), raw);
        }
    }
}

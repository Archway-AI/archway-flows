use std::{
    collections::{BTreeMap, BTreeSet},
    future::{Future, poll_fn},
    pin::Pin,
    task::Poll,
};

use flows_kernel::{
    canonical::canonicalize_json,
    expr::{eval_expr, parse_expr},
    ir::{Config, ExprOrString, MergeMode, NodeKind, NodeSpec, OnErrorStrategy},
};
use serde_json::{Value, json};
use temporalio_sdk::WorkflowCancellationToken;

use super::{
    Execution, Graph, State, Step, StepResult,
    actions::ActionIds,
    children::{ChildFailure, after_completed_mutations},
    graph::{CompletedActions, is_terminal_error_code},
    step::{FailureEvidence, GOVERNED_TERMINAL_V1_PATCH, PARTIAL_FAILURE},
};
use crate::activities::{FlowActivities, ShapeInput, ShapeOperation};

fn branches<'a>(graph: &Graph<'a>, node: &NodeSpec) -> BTreeMap<&'a str, BTreeSet<&'a str>> {
    let mut ports = BTreeMap::<_, BTreeSet<_>>::new();
    let routes_errors = node
        .on_error
        .as_ref()
        .is_some_and(|policy| policy.strategy == OnErrorStrategy::Route);
    for edge in graph.edges {
        if edge.from != node.id || (routes_errors && edge.port == "error") {
            continue;
        }
        let name = if edge.port == "out"
            && matches!(node.kind, NodeKind::Parallel { branches: None, .. })
        {
            &edge.to
        } else {
            &edge.port
        };
        ports
            .entry(name.as_str())
            .or_default()
            .insert(edge.to.as_str());
    }
    ports
}

pub(super) fn merge_for<'a>(graph: &Graph<'a>, node: &NodeSpec) -> StepResult<&'a NodeSpec> {
    let ports = branches(graph, node);
    if ports.len() < 2 {
        return Err("INVALID_BRANCH");
    }
    let mut reachable = BTreeMap::new();
    for id in ports.into_values().flatten() {
        reachable.insert(id, BTreeSet::from([id]));
    }
    let count = reachable.len();
    for &candidate in &graph.ordered {
        let Some(sources) = reachable.remove(candidate.id.as_str()) else {
            continue;
        };
        if sources.len() == count && matches!(candidate.kind, NodeKind::Merge { .. }) {
            return Ok(candidate);
        }
        for edge in graph.edges.iter().filter(|e| e.from == candidate.id) {
            if edge.port == "item" && matches!(candidate.kind, NodeKind::ForEach { .. }) {
                continue;
            }
            reachable.entry(&edge.to).or_default().extend(&sources);
        }
    }
    Err("MISSING_MERGE")
}

type BranchResult = StepResult<(Config, Option<Value>)>;
type Pending<'a> = BTreeMap<String, Pin<Box<dyn Future<Output = BranchResult> + 'a>>>;

async fn next_branch(pending: &mut Pending<'_>) -> (String, BranchResult) {
    let (name, result) = poll_fn(|cx| {
        for (name, branch) in pending.iter_mut() {
            if let Poll::Ready(result) = branch.as_mut().poll(cx) {
                return Poll::Ready((name.clone(), result));
            }
        }
        Poll::Pending
    })
    .await;
    pending.remove(&name);
    (name, result)
}

const BRANCH_SEVERITY: [&str; 3] = [
    "LEDGER_COMPLETION_UNCONFIRMED",
    "GOVERNED_OUTCOME_UNKNOWN",
    PARTIAL_FAILURE,
];

fn severity(code: &str, governed_terminal: &impl Fn() -> bool) -> Option<usize> {
    BRANCH_SEVERITY
        .iter()
        .position(|known| *known == code)
        .or_else(|| {
            (is_terminal_error_code(code) && governed_terminal()).then_some(BRANCH_SEVERITY.len())
        })
}

fn supersedes(
    code: &'static str,
    independent: bool,
    outcome: StepResult<()>,
    governed_terminal: &impl Fn() -> bool,
) -> bool {
    let settled = outcome
        .err()
        .and_then(|current| severity(current, governed_terminal));
    match (severity(code, governed_terminal), settled) {
        (Some(rank), Some(current)) => rank < current,
        (Some(_), None) => true,
        (None, Some(_)) => false,
        (None, None) => code == "CANCELLED" && independent,
    }
}

#[derive(Default)]
struct BranchResults {
    steps: BTreeMap<String, Config>,
    reached: BTreeMap<String, Value>,
    completed: Vec<String>,
    skipped: BTreeSet<String>,
    errors: BTreeMap<String, &'static str>,
    trackers: BTreeMap<String, CompletedActions>,
    completed_action_ids: ActionIds,
    evidence: Option<FailureEvidence>,
}

impl BranchResults {
    fn settle(
        &mut self,
        name: &str,
        result: BranchResult,
        cancelled: bool,
        governed_terminal: &impl Fn() -> bool,
    ) -> BranchResult {
        let committed = self
            .trackers
            .remove(name)
            .map(|tracker| tracker.snapshot())
            .unwrap_or_default();
        self.completed_action_ids.extend(&committed);
        let discards_commit = cancelled && !committed.is_empty() && governed_terminal();
        let code = match result {
            Ok(_) if discards_commit => "CANCELLED",
            Ok(reached) => return Ok(reached),
            Err(code) => code,
        };
        let failure =
            after_completed_mutations(ChildFailure::bare(code), &committed, governed_terminal);
        if let Some(evidence) = failure.evidence {
            self.evidence.get_or_insert_default().merge(*evidence);
        }
        Err(failure.code)
    }

    async fn collect(
        &mut self,
        mode: MergeMode,
        n: Option<u32>,
        mut pending: Pending<'_>,
        mut tokens: BTreeMap<&str, WorkflowCancellationToken>,
        governed_terminal: impl Fn() -> bool,
    ) -> StepResult<()> {
        let quorum = match mode {
            MergeMode::FirstCompleted => Some(1),
            MergeMode::NOf => Some(n.filter(|&n| n > 0).ok_or("INVALID_MERGE")? as usize),
            _ => None,
        };
        let mut outcome = loop {
            if let Some(required) = quorum {
                if self.reached.len() >= required {
                    break Ok(());
                }
                if self.reached.len() + pending.len() < required {
                    break Err(if mode == MergeMode::FirstCompleted {
                        "MERGE_NO_REACHABLE_BRANCH"
                    } else {
                        "MERGE_QUORUM_NOT_MET"
                    });
                }
            }
            if pending.is_empty() {
                break Ok(());
            }
            let (name, result) = next_branch(&mut pending).await;
            tokens.remove(name.as_str());
            let (steps, value) = match self.settle(&name, result, false, &governed_terminal) {
                Ok(result) => result,
                Err(
                    code @ ("LEDGER_COMPLETION_UNCONFIRMED"
                    | "GOVERNED_OUTCOME_UNKNOWN"
                    | PARTIAL_FAILURE
                    | "CONSENT_WITHDRAWN"
                    | "RAW_SECRET_IN_RESPONSE"
                    | super::replay::REFUSED
                    | "CANCELLED"),
                ) => break Err(code),
                Err(code) if is_terminal_error_code(code) && governed_terminal() => {
                    break Err(code);
                }
                Err(code) if quorum.is_some() => {
                    self.errors.insert(name, code);
                    continue;
                }
                Err(code) => break Err(code),
            };
            self.steps.insert(name.clone(), steps);
            if let Some(value) = value {
                self.completed.push(name.clone());
                self.reached.insert(name, value);
            } else {
                self.skipped.insert(name);
            }
        };
        tokens.retain(|_, token| !token.is_cancelled());
        for token in tokens.values() {
            token.cancel();
        }
        while !pending.is_empty() {
            let (name, result) = next_branch(&mut pending).await;
            let independent = !tokens.contains_key(name.as_str());
            let Err(code) = self.settle(&name, result, !independent, &governed_terminal) else {
                continue;
            };
            if supersedes(code, independent, outcome, &governed_terminal) {
                outcome = Err(code);
            }
        }
        outcome
    }
}

pub(super) async fn run<W: State>(
    exec: &Execution<'_, W>,
    node: &NodeSpec,
    merge: &NodeSpec,
    data: &mut Value,
    step: &mut Step<'_>,
) -> StepResult<Value> {
    let NodeKind::Merge { mode, n, .. } = &merge.kind else {
        return Err("INVALID_MERGE");
    };
    let inherited = data
        .get("steps")
        .and_then(Value::as_object)
        .ok_or("INVALID_DEFINITION")?;
    let mut tokens = BTreeMap::new();
    let mut pending = Pending::new();
    let mut results = BranchResults::default();
    for (name, active) in branches(exec.graph, node) {
        let branch = Execution {
            ctx: exec.ctx,
            run: exec.run,
            graph: exec.graph,
            cancel: exec.cancel.child_token(),
            scope: exec.scope.branch(&node.id, name),
            stop: Some(merge.id.as_str()),
            completed: CompletedActions::default(),
        };
        tokens.insert(name, branch.cancel.clone());
        results
            .trackers
            .insert(name.to_owned(), branch.completed.clone());
        let mut context = data.clone();
        pending.insert(
            name.to_owned(),
            Box::pin(async move {
                let value = branch.walk(active, &mut context).await?;
                let steps = context
                    .get_mut("steps")
                    .and_then(Value::as_object_mut)
                    .ok_or("INVALID_DEFINITION")?;
                steps.retain(|id, _| !inherited.contains_key(id));
                Ok((std::mem::take(steps), value))
            }),
        );
    }

    let governed_terminal = || exec.ctx.patched(GOVERNED_TERMINAL_V1_PATCH);
    let outcome = results
        .collect(*mode, *n, pending, tokens, governed_terminal)
        .await;
    let BranchResults {
        steps: updates,
        reached,
        completed,
        skipped,
        errors,
        completed_action_ids,
        evidence,
        ..
    } = results;
    step.completed_action_ids = completed_action_ids;
    let steps = data
        .get_mut("steps")
        .and_then(Value::as_object_mut)
        .ok_or("INVALID_DEFINITION")?;
    for changes in updates.into_values() {
        steps.extend(changes);
    }
    if let Err(code) = outcome {
        return Err(fail_merge(step, code, evidence, governed_terminal));
    }
    let reached = Reached {
        branches: reached,
        completed,
        skipped,
        errors,
    };
    merge_output(exec, merge, reached, data)
        .await
        .map_err(|code| step.terminal(code))
}

struct Reached {
    branches: BTreeMap<String, Value>,
    completed: Vec<String>,
    skipped: BTreeSet<String>,
    errors: BTreeMap<String, &'static str>,
}

async fn merge_output<W: State>(
    exec: &Execution<'_, W>,
    merge: &NodeSpec,
    reached: Reached,
    data: &Value,
) -> StepResult<Value> {
    let NodeKind::Merge {
        mode, n, join_key, ..
    } = &merge.kind
    else {
        return Err("INVALID_MERGE");
    };
    let Reached {
        branches: reached,
        completed,
        skipped,
        errors,
    } = reached;
    let mut output = match mode {
        MergeMode::WaitAllReachable => json!({
            "mode":"wait_all_reachable", "branches":reached, "skipped":skipped
        }),
        MergeMode::FirstCompleted => {
            let winner = completed.first().ok_or("MERGE_NO_REACHABLE_BRANCH")?;
            let output = &reached[winner];
            json!({"mode":"first_completed", "winner":winner, "output":output, "branches":reached})
        }
        MergeMode::NOf => json!({
            "mode":"n_of", "n":n, "completed":completed, "branches":reached
        }),
        MergeMode::JoinByKey => {
            let key = join_key.as_ref().ok_or("INVALID_MERGE")?;
            if reached.values().any(contains_blob_ref)
                && exec.ctx.patched(super::BLOB_CONSUMER_V1_PATCH)
            {
                let mut opts = exec.run.options(Some(merge));
                opts.cancellation_token = Some(exec.cancel.clone());
                exec.ctx
                    .execute_activity(
                        FlowActivities::shape_data,
                        ShapeInput {
                            org_id: exec.run.org_id.clone(),
                            operation: ShapeOperation::JoinByKey {
                                key: key.clone(),
                                reached,
                                data: data.clone(),
                            },
                        },
                        opts,
                    )
                    .await
                    .map_err(|_| "INVALID_JOIN_RECORD")?
            } else {
                join_by_key_values(key, &reached, data)?
            }
        }
    };
    if !errors.is_empty() {
        if output.get("$blobRef").is_some() {
            output = json!({"mode":"join_by_key", "data":output, "errors":errors});
        } else if output.is_object() {
            output["errors"] = json!(errors);
        }
    }
    Ok(output)
}

fn fail_merge(
    step: &mut Step<'_>,
    code: &'static str,
    evidence: Option<FailureEvidence>,
    governed_terminal: impl Fn() -> bool,
) -> &'static str {
    let committed = step.completed_action_ids.clone();
    step.fail_from_child(after_completed_mutations(
        ChildFailure::evidenced(code, evidence),
        &committed,
        governed_terminal,
    ))
}

fn contains_blob_ref(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.contains_key("$blobRef") || map.values().any(contains_blob_ref),
        Value::Array(items) => items.iter().any(contains_blob_ref),
        _ => false,
    }
}

pub(crate) fn join_by_key_values(
    key: &ExprOrString,
    reached: &BTreeMap<String, Value>,
    data: &Value,
) -> StepResult<Value> {
    let mut groups = BTreeMap::<String, Config>::new();
    let mut expression = match key {
        ExprOrString::Expr(expr) => Some((
            parse_expr(&expr.source).map_err(|_| "INVALID_EXPRESSION")?,
            data.clone(),
        )),
        ExprOrString::String(_) => None,
    };
    for value in reached.values() {
        let records = match value {
            Value::Array(items) => items.as_slice(),
            other => std::slice::from_ref(other),
        };
        for (index, record) in records.iter().enumerate() {
            let fields = record.as_object().ok_or("INVALID_JOIN_RECORD")?;
            let raw = if let Some((expr, context)) = &mut expression {
                context["trigger"] = record.clone();
                context["loop"] = json!({"item":record, "index":index});
                eval_expr(expr, context).map_err(|_| "INVALID_EXPRESSION")?
            } else {
                key.as_str()
                    .split('.')
                    .try_fold(record, |v, part| v.get(part))
                    .ok_or("INVALID_JOIN_KEY")?
                    .clone()
            };
            let name = match raw {
                Value::Null => return Err("INVALID_JOIN_KEY"),
                Value::String(s) => format!("s:{s}"),
                Value::Bool(b) => format!("b:{b}"),
                other => {
                    let tag = match other {
                        Value::Number(_) => "n",
                        Value::Array(_) => "a",
                        _ => "o",
                    };
                    let encoded = canonicalize_json(&other).map_err(|_| "INVALID_JOIN_KEY")?;
                    format!("{tag}:{encoded}")
                }
            };
            groups.entry(name).or_default().extend(fields.clone());
        }
    }
    Ok(json!({
        "mode":"join_by_key", "key":key.as_str(), "branches":reached,
        "items":groups.values().collect::<Vec<_>>(), "byKey":groups,
    }))
}

#[cfg(test)]
use join_by_key_values as join_by_key;

#[cfg(test)]
mod tests;

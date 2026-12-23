use flows_kernel::expr::{eval_expr, parse_expr};
use flows_kernel::filter::{evaluate_filter, parse_filter};
use flows_kernel::validate_flow_value;
use serde_json::{Value, json};
use std::io::Read;
use std::time::Instant;

struct PassResult {
    flow_ms: f64,
    expr_ms: f64,
    filter_ms: f64,
    flow_valid: u64,
    flow_issues: u64,
    expr_bytes: u64,
    expr_evals: u64,
    filter_matches: u64,
    filter_evals: u64,
    errors: u64,
}

fn field<'a>(workload: &'a Value, key: &str) -> &'a Value {
    workload
        .get(key)
        .unwrap_or_else(|| panic!("workload is missing {key}"))
}

fn count(workload: &Value, key: &str) -> usize {
    field(workload, key)
        .as_u64()
        .unwrap_or_else(|| panic!("{key} must be an integer")) as usize
}

fn run_pass(workload: &Value) -> PassResult {
    let flow = field(workload, "flow");
    let expressions: Vec<&str> = field(workload, "expressions")
        .as_array()
        .expect("expressions must be an array")
        .iter()
        .map(|v| v.as_str().expect("expression must be a string"))
        .collect();
    let contexts = field(workload, "contexts")
        .as_array()
        .expect("contexts must be an array");
    let trigger_filter = field(workload, "triggerFilter");
    let branch_filter = field(workload, "branchFilter");
    let flow_iterations = count(workload, "flowIterations");
    let mut errors = 0u64;

    let started = Instant::now();
    let mut flow_valid = 0u64;
    let mut flow_issues = 0u64;
    for _ in 0..flow_iterations {
        let report = validate_flow_value(flow);
        if report.valid {
            flow_valid += 1;
        }
        flow_issues += (report.errors.len() + report.warnings.len()) as u64;
    }
    let flow_ms = started.elapsed().as_secs_f64() * 1000.0;

    let started = Instant::now();
    let mut expr_bytes = 0u64;
    let mut expr_evals = 0u64;
    for ctx in contexts {
        for source in &expressions {
            match parse_expr(source).and_then(|expr| eval_expr(&expr, ctx)) {
                Ok(value) => {
                    expr_bytes += value.to_string().len() as u64;
                    expr_evals += 1;
                }
                Err(_) => errors += 1,
            }
        }
    }
    let expr_ms = started.elapsed().as_secs_f64() * 1000.0;

    let started = Instant::now();
    let mut filter_matches = 0u64;
    let mut filter_evals = 0u64;
    for ctx in contexts {
        let trigger = ctx.get("trigger").unwrap_or(&Value::Null);
        let pairs = [(trigger_filter, trigger), (branch_filter, ctx)];
        for (raw, target) in pairs {
            match parse_filter(raw).and_then(|node| evaluate_filter(&node, target)) {
                Ok(matched) => {
                    filter_evals += 1;
                    if matched {
                        filter_matches += 1;
                    }
                }
                Err(_) => errors += 1,
            }
        }
    }
    let filter_ms = started.elapsed().as_secs_f64() * 1000.0;

    PassResult {
        flow_ms,
        expr_ms,
        filter_ms,
        flow_valid,
        flow_issues,
        expr_bytes,
        expr_evals,
        filter_matches,
        filter_evals,
        errors,
    }
}

fn sample_outputs(workload: &Value) -> Vec<Value> {
    let expressions = field(workload, "expressions").as_array().expect("array");
    let contexts = field(workload, "contexts").as_array().expect("array");
    let mut out = Vec::new();
    for ctx in contexts.iter().take(3) {
        for source in expressions {
            let source = source.as_str().expect("string");
            let value = parse_expr(source)
                .and_then(|expr| eval_expr(&expr, ctx))
                .unwrap_or_else(|err| panic!("sample expression failed: {err}"));
            out.push(value);
        }
    }
    out
}

fn main() {
    let mut raw = String::new();
    std::io::stdin()
        .read_to_string(&mut raw)
        .expect("read workload from stdin");
    let workload: Value = serde_json::from_str(&raw).expect("workload is JSON");
    let runs = count(&workload, "runs");
    let warmups = count(&workload, "warmups");
    for _ in 0..warmups {
        run_pass(&workload);
    }
    let passes: Vec<Value> = (0..runs)
        .map(|_| {
            let r = run_pass(&workload);
            json!({
                "flowMs": r.flow_ms,
                "exprMs": r.expr_ms,
                "filterMs": r.filter_ms,
                "flowValid": r.flow_valid,
                "flowIssues": r.flow_issues,
                "exprBytes": r.expr_bytes,
                "exprEvals": r.expr_evals,
                "filterMatches": r.filter_matches,
                "filterEvals": r.filter_evals,
                "errors": r.errors,
            })
        })
        .collect();
    let report = json!({
        "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
        "passes": passes,
        "samples": sample_outputs(&workload),
    });
    println!("{report}");
}

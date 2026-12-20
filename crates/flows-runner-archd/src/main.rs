use flows_runner_archd::sandbox::{IsolationReport, probe_linux_isolation};
use std::process::ExitCode;

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let arg = args.next();
    match (arg.as_deref().and_then(|s| s.to_str()), args.next()) {
        (Some("--check-isolation"), None) => {
            let report = probe_linux_isolation().unwrap_or_else(|err| {
                let details = match err {
                    flows_runner_archd::CliError::IsolationUnavailable { details } => details,
                    _ => err.to_string(),
                };
                IsolationReport::unavailable(details)
            });
            println!("{}", serde_json::json!(report));
            if report.enforced {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(2)
            }
        }
        (Some("--help" | "-h"), None) => {
            println!(
                "Usage: flows-runner-archd --check-isolation\nProbe Linux sandbox enforcement and print a JSON report."
            );
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("Usage: flows-runner-archd --check-isolation | --help");
            ExitCode::from(2)
        }
    }
}

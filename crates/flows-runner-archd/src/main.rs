use flows_runner_archd::sandbox::check_isolation;
use std::process::ExitCode;

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let arg = args.next();
    match (arg.as_deref().and_then(|s| s.to_str()), args.next()) {
        (Some("--check-isolation"), None) => {
            let report = check_isolation();
            println!("{}", serde_json::json!(report));
            if report.enforced {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(2)
            }
        }
        (Some("--help" | "-h"), None) => {
            println!(
                "Usage: flows-runner-archd --check-isolation\nProbe Linux sandbox enforcement and print a JSON report.\nTo run the Temporal CLI runner worker daemon, use `flows-runner serve`."
            );
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("Usage: flows-runner-archd --check-isolation | --help");
            ExitCode::from(2)
        }
    }
}

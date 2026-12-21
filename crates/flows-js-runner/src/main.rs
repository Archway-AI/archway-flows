#![forbid(unsafe_code)]

mod compiler;
mod runner;

fn main() -> std::process::ExitCode {
    runner::run_js_runner_stdio()
}

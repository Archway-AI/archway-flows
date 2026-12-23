use std::{
    env, fs,
    net::{SocketAddr, TcpListener},
    path::Path,
    process::{Child, Command, Stdio},
    time::Duration,
};

use reqwest::Url;
use serde_json::Value;
use temporalio_client::{Connection, ConnectionOptions};
use tokio::time::{sleep, timeout};
use uuid::Uuid;

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub const API_TOKEN: &str = "test-api";
pub const WEBHOOK_SECRET: &str = "phase0-webhook-test";
pub const INTERNAL_SECRET: &str = "phase0-internal-test";
pub const BRIDGE_SECRET: &str = "phase0-bridge-test";
const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../..");
const STARTUP: Duration = Duration::from_secs(30);
const RETRY: Duration = Duration::from_millis(100);

struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Process {
    fn check(&mut self, name: &str) -> Result<()> {
        if let Some(status) = self.0.try_wait()? {
            return Err(format!("{name} exited during startup ({status})").into());
        }
        Ok(())
    }
}

struct Container(String);

impl Drop for Container {
    fn drop(&mut self) {
        let result = Command::new("docker")
            .args(["rm", "--force", "--volumes", &self.0])
            .stdout(Stdio::null())
            .status();
        if !result.is_ok_and(|s| s.success()) {
            eprintln!("Could not remove test Postgres container {}", self.0);
        }
    }
}

fn free_addr() -> Result<SocketAddr> {
    Ok(TcpListener::bind("127.0.0.1:0")?.local_addr()?)
}

async fn temporal() -> Result<(String, Option<Process>)> {
    if let Ok(addr) = env::var("TEMPORAL_ADDRESS") {
        return Ok((
            addr.trim_start_matches("http://")
                .trim_end_matches('/')
                .into(),
            None,
        ));
    }
    let addr = free_addr()?;
    let mut child = Process(
        Command::new("temporal")
            .args([
                "server",
                "start-dev",
                "--headless",
                "--ip",
                "127.0.0.1",
                "--port",
                &addr.port().to_string(),
            ])
            .spawn()?,
    );
    let url = Url::parse(&format!("http://{addr}"))?;
    timeout(STARTUP, async {
        loop {
            child.check("Temporal")?;
            if Connection::connect(ConnectionOptions::new(url.clone()).build())
                .await
                .is_ok()
            {
                return Result::Ok(());
            }
            sleep(RETRY).await;
        }
    })
    .await
    .map_err(|_| "Temporal dev server did not become ready")??;
    Ok((addr.to_string(), Some(child)))
}

async fn postgres() -> Result<(String, Option<Container>)> {
    if let Ok(admin_url) = env::var("FLOWS_TEST_DATABASE_URL") {
        return Ok((admin_url, None));
    }
    let password = Uuid::new_v4();
    let output = Command::new("docker")
        .args([
            "run",
            "--rm",
            "--detach",
            "--publish",
            "127.0.0.1::5432",
            "--env",
            "POSTGRES_PASSWORD",
            "postgres:18-alpine",
        ])
        .env("POSTGRES_PASSWORD", password.to_string())
        .stderr(Stdio::inherit())
        .output()?;
    assert!(
        output.status.success(),
        "docker run postgres:18-alpine failed"
    );
    let container = Container(String::from_utf8(output.stdout)?.trim().to_owned());
    let port = Command::new("docker")
        .args(["port", &container.0, "5432/tcp"])
        .output()?;
    assert!(port.status.success(), "docker port failed");
    let addr: SocketAddr = String::from_utf8(port.stdout)?.trim().parse()?;
    timeout(STARTUP, async {
        loop {
            if Command::new("docker")
                .args([
                    "exec",
                    &container.0,
                    "pg_isready",
                    "-h",
                    "127.0.0.1",
                    "-U",
                    "postgres",
                ])
                .stdout(Stdio::null())
                .status()?
                .success()
            {
                return Result::Ok(());
            }
            sleep(RETRY).await;
        }
    })
    .await
    .map_err(|_| "Postgres did not become ready")??;
    Ok((
        format!("postgres://postgres:{password}@{addr}/postgres"),
        Some(container),
    ))
}

fn bootstrap(admin_url: &str) -> Result<Url> {
    let password = env::var("FLOWS_TEST_APP_PASSWORD")
        .unwrap_or_else(|_| "flows_test_app_password_2026".into());
    let mut app_url = Url::parse(admin_url)?;
    app_url
        .set_username("flows_app")
        .map_err(|_| "bad database URL")?;
    app_url
        .set_password(Some(&password))
        .map_err(|_| "bad database URL")?;
    let status = Command::new("node")
        .arg("tests/support/database.mjs")
        .env("FLOWS_TEST_DATABASE_URL", admin_url)
        .env("FLOWS_TEST_APP_PASSWORD", password)
        .env("DATABASE_URL", app_url.as_str())
        .status()?;
    assert!(
        status.success(),
        "Postgres 18 bootstrap or RLS assertion failed"
    );
    Ok(app_url)
}

fn ensure_js_built() -> Result<()> {
    let root = Path::new(ROOT);
    if !root.join("node_modules").exists() {
        assert!(
            Command::new("pnpm")
                .current_dir(root)
                .args(["install", "--no-lockfile"])
                .status()?
                .success()
        );
    }
    if [
        "apps/api/dist/server.js",
        "packages/cli/dist/index.js",
        "packages/kernel-wasm/dist/flows_kernel.wasm",
    ]
    .iter()
    .any(|file| !root.join(file).exists())
    {
        assert!(
            Command::new("pnpm")
                .current_dir(root)
                .args(["-r", "build"])
                .status()?
                .success()
        );
    }
    Ok(())
}

pub struct Services {
    pub api_url: String,
    pub bridge: SocketAddr,
    pub temporal_address: String,
    _api: Process,
    _temporal: Option<Process>,
    _postgres: Option<Container>,
}

impl Services {
    pub async fn start(org: &str) -> Result<Self> {
        ensure_js_built()?;
        let (admin_url, postgres) = postgres().await?;
        let db_url = bootstrap(&admin_url)?;
        let (temporal_address, temporal) = temporal().await?;
        let addr = free_addr()?;
        let api_url = format!("http://{addr}");
        let bridge = free_addr()?;
        let mut api = Process(
            Command::new("node")
                .current_dir(ROOT)
                .arg("apps/api/dist/server.js")
                .env("HOST", "127.0.0.1")
                .env("PORT", addr.port().to_string())
                .env_remove("FLOWS_TEST_DATABASE_URL")
                .env("DATABASE_URL", db_url.as_str())
                .env("ARCHWAY_FLOWS_ORG_ID", org)
                .env("ARCHWAY_FLOWS_INGRESS_ORG_SLUG", "demo")
                .env("ARCHWAY_FLOWS_TOKEN", API_TOKEN)
                .env("ARCHWAY_FLOWS_WEBHOOK_SECRET", WEBHOOK_SECRET)
                .env("ARCHWAY_FLOWS_INTERNAL_SECRET", INTERNAL_SECRET)
                .env("ARCHWAY_FLOWS_BRIDGE_URL", format!("http://{bridge}"))
                .env("ARCHWAY_FLOWS_BRIDGE_SECRET", BRIDGE_SECRET)
                .spawn()?,
        );
        timeout(STARTUP, async {
            loop {
                api.check("Flows API")?;
                if reqwest::get(format!("{api_url}/readyz"))
                    .await
                    .is_ok_and(|r| r.status().is_success())
                {
                    return Result::Ok(());
                }
                sleep(RETRY).await;
            }
        })
        .await
        .map_err(|_| "Flows API did not become ready")??;
        Ok(Self {
            api_url,
            bridge,
            temporal_address,
            _api: api,
            _temporal: temporal,
            _postgres: postgres,
        })
    }

    pub fn apply(&self, definition: &Value) -> Result<()> {
        let file = env::temp_dir().join(format!("flows-phase0-{}.json", Uuid::new_v4()));
        fs::write(&file, serde_json::to_vec(definition)?)?;
        let output = Command::new("node")
            .current_dir(ROOT)
            .args(["packages/cli/dist/index.js", "apply", "--live"])
            .arg(&file)
            .env("ARCHWAY_FLOWS_API_URL", &self.api_url)
            .env("ARCHWAY_FLOWS_TOKEN", API_TOKEN)
            .stderr(Stdio::inherit())
            .output();
        fs::remove_file(file)?;
        let output = output?;
        assert!(
            output.status.success(),
            "CLI apply failed: {}",
            String::from_utf8_lossy(&output.stdout)
        );
        let plan: Value = serde_json::from_slice(&output.stdout)?;
        assert_eq!(plan["ok"], true);
        assert_eq!(plan["has_changes"], true);
        Ok(())
    }
}

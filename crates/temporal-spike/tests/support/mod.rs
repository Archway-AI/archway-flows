use std::{
    env,
    net::TcpStream,
    process::{Child, Command},
    sync::{Arc, Mutex, atomic::AtomicUsize},
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use temporal_spike::{ApprovalGate, Batch, CountOnce, Fixtures, Item, Pipeline};
use temporalio_client::{
    Client, ClientOptions, Connection, ConnectionOptions, Url, WorkflowStartOptions,
};
use temporalio_sdk::{Runtime, Worker, WorkerOptions};
use tokio::time::{sleep, timeout};
use uuid::Uuid;

struct Server {
    users: usize,
    child: Option<Child>,
}

// Rust's test runner can overlap tests or run them one at a time. Serialize
// the first probe/spawn and last kill/wait so no test loses its server.
static SERVER: Mutex<Server> = Mutex::new(Server {
    users: 0,
    child: None,
});

struct Lease;

impl Lease {
    fn acquire(url: &Url) -> Result<Self> {
        let mut server = SERVER.lock().unwrap();
        if server.users == 0 {
            let host = url.host_str().context("missing Temporal host")?;
            let port = url
                .port_or_known_default()
                .context("missing Temporal port")?;
            if matches!(host, "127.0.0.1" | "localhost")
                && TcpStream::connect((host, port)).is_err()
            {
                ensure!(url.scheme() == "http", "start-dev requires an HTTP address");
                let ui_port = port.checked_add(1000).context("UI port out of range")?;
                let child = Command::new("temporal")
                    .args([
                        "server",
                        "start-dev",
                        "--port",
                        &port.to_string(),
                        "--ui-port",
                        &ui_port.to_string(),
                    ])
                    .spawn()
                    .context("cannot launch Temporal CLI")?;
                eprintln!("Started Temporal dev server PID {} on {port}", child.id());
                server.child = Some(child);
            }
        }
        server.users += 1;
        Ok(Self)
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut server = SERVER.lock().unwrap();
        server.users -= 1;
        if server.users == 0
            && let Some(mut child) = server.child.take()
        {
            let _ = child.kill();
            child.wait().expect("reap Temporal dev server");
            eprintln!("Reaped Temporal dev server PID {}", child.id());
        }
    }
}

async fn connect(url: Url) -> Result<Client> {
    loop {
        if let Some(child) = SERVER.lock().unwrap().child.as_mut()
            && let Some(status) = child.try_wait()?
        {
            bail!("Temporal start-dev exited during startup with {status}");
        }
        match Connection::connect(ConnectionOptions::new(url.clone()).build()).await {
            Ok(conn) => return Ok(Client::new(conn, ClientOptions::new("default").build())?),
            Err(err) if SERVER.lock().unwrap().child.is_none() => return Err(err.into()),
            Err(_) => sleep(Duration::from_millis(100)).await,
        }
    }
}

pub struct Case {
    pub client: Client,
    pub queue: String,
    pub id: String,
    pub count: Arc<AtomicUsize>,
}

impl Case {
    pub fn options(&self) -> WorkflowStartOptions {
        WorkflowStartOptions::new(&self.queue, &self.id)
            .execution_timeout(Duration::from_secs(60))
            .build()
    }
}

pub async fn with_worker(test: impl AsyncFnOnce(&Case) -> Result<()>) -> Result<()> {
    let address = env::var("TEMPORAL_ADDRESS").unwrap_or_else(|_| "http://127.0.0.1:17233".into());
    let url = if address.contains("://") {
        Url::parse(&address)?
    } else {
        Url::parse(&format!("http://{address}"))?
    };
    let _lease = Lease::acquire(&url)?;
    let runtime = Runtime::from_current_tokio(Default::default())?;
    let case = Case {
        client: timeout(Duration::from_secs(25), connect(url))
            .await
            .context("Temporal startup")??,
        queue: format!("spike-{}", Uuid::new_v4()),
        id: format!("org_demo:commerce.order_review:evt_{}", Uuid::new_v4()),
        count: Arc::default(),
    };
    let options = WorkerOptions::new(&case.queue)
        .register_workflow::<CountOnce>()?
        .register_workflow::<ApprovalGate>()?
        .register_workflow::<Pipeline>()?
        .register_workflow::<Item>()?
        .register_workflow::<Batch>()?
        .register_activities(Fixtures(case.count.clone()))
        .build();
    let mut worker = Worker::new(&runtime, case.client.clone(), options)?;
    let shutdown = worker.shutdown_handle();
    let run = worker.run();
    tokio::pin!(run);
    let result = tokio::select! {
        exit = &mut run => bail!("worker exited early: {exit:?}"),
        result = timeout(Duration::from_secs(45), test(&case)) => result,
    };
    shutdown();
    timeout(Duration::from_secs(15), run)
        .await
        .context("worker shutdown")??;
    result.context("Temporal test timeout")?
}

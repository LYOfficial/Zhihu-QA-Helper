use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    thread,
};

use anyhow::{anyhow, Context, Result};
use axum::{
    extract::{Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::json;
use tokio::{
    runtime::{Handle, Runtime},
    sync::oneshot,
};
use tower::ServiceExt;

use crate::{api, db::Db, scheduler, state::AppState, tasks, AgentGuard};

const MARKER: &str = ".clear-local-data.pending";

struct Worker {
    runtime: Runtime,
    agent: AgentGuard,
    state: crate::state::Shared,
}

impl Worker {
    fn start(dir: &Path, installed: Option<&Path>) -> Result<Self> {
        let port = std::env::var("ZHIHU_QA_AGENT_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or_else(super::free_port);
        let mut db = Db::open(dir)?;
        let revoked = installed.map(|runtime| crate::notification_login::apply_installation(&mut db, runtime)).transpose()?.flatten();
        let runtime = Runtime::new()?;
        let state = AppState::new(db, dir.to_owned(), port);
        let agent = super::spawn_agent(port, dir, installed, &state.agent.notification_key);
        runtime.block_on(async {
            if let Some(session) = revoked {
                let st = state.clone();
                tokio::spawn(async move { st.oauth.revoke(&session).await });
            }
            tasks::recover_stale_jobs(&state).await;
            scheduler::spawn(state.clone());
            let st = state.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                tasks::sync_after_login(&st, None).await;
            });
        });
        Ok(Self {
            runtime,
            agent,
            state,
        })
    }

    fn close_browser(&self) {
        self.runtime.block_on(async {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(4),
                self.state.agent.post("/v1/notification-browser/close-all", &json!({}))).await;
        });
    }

    fn stop_for_reset(self) -> Option<String> {
        self.close_browser();
        drop(self.runtime);
        drop(self.agent);
        self.state
            .db
            .blocking_lock()
            .conn
            .query_row(
                "SELECT oauth_session FROM account WHERE id=1 AND oauth_session<>''",
                [],
                |row| row.get(0),
            )
            .optional()
            .ok()
            .flatten()
    }
}

type Dispatch = Arc<Mutex<Option<(Handle, Router)>>>;
type Reply = oneshot::Sender<Result<()>>;
enum Command {
    Reset(Reply),
    Stop,
}

pub struct Host(mpsc::SyncSender<Command>, thread::JoinHandle<()>);

impl Host {
    pub fn stop(self) {
        let _ = self.0.send(Command::Stop);
        let _ = self.1.join();
    }
}

#[derive(Clone)]
struct Service {
    active: Dispatch,
    reset: mpsc::SyncSender<Command>,
}

// 监听端口持续可用，清理时整体停止旧内核的请求、后台任务和智能体。
pub async fn start(dir: PathBuf, installed: Option<PathBuf>) -> Result<(Router, Host)> {
    let active = Dispatch::default();
    let service_handle = active.clone();
    let (reset, requests) = mpsc::sync_channel(0);
    let (ready, startup) = oneshot::channel();
    let outer = Handle::current();
    let thread = thread::spawn(move || {
        let launch = || -> Result<Worker> {
            if dir.join(MARKER).try_exists()? {
                finish_reset(&dir)?;
            }
            let worker = Worker::start(&dir, installed.as_deref())?;
            *service_handle.lock().unwrap() = Some((
                worker.runtime.handle().clone(),
                api::router(worker.state.clone()),
            ));
            Ok(worker)
        };
        let mut worker = match launch() {
            Ok(worker) => {
                let _ = ready.send(Ok(()));
                Some(worker)
            }
            Err(e) => {
                let _ = ready.send(Err(e));
                return;
            }
        };
        while let Ok(Command::Reset(reply)) = requests.recv() {
            let result = (|| -> Result<()> {
                if !dir.join(MARKER).try_exists()? {
                    fs::File::create_new(dir.join(MARKER))?.sync_all()?;
                }
                service_handle.lock().unwrap().take();
                if let Some(session) = worker.take().and_then(Worker::stop_for_reset) {
                    outer.block_on(crate::oauth::Client::new().revoke(&session));
                }
                worker = Some(launch()?);
                Ok(())
            })();
            let _ = reply.send(result);
        }
        service_handle.lock().unwrap().take();
        if let Some(worker) = worker { worker.close_browser(); }
    });
    startup.await??;
    let app = Router::new()
        .route("/settings/clear-data", post(clear))
        .fallback(dispatch)
        .with_state(Service {
            active,
            reset: reset.clone(),
        });
    Ok((Router::new().nest("/api", app), Host(reset, thread)))
}

async fn dispatch(State(service): State<Service>, request: Request) -> Response {
    let response = service
        .active
        .lock()
        .unwrap()
        .as_ref()
        .map(|(handle, app)| handle.spawn(app.clone().oneshot(request)));
    if let Some(task) = response {
        if let Ok(Ok(response)) = task.await {
            return response;
        }
    }
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({"error":"本机数据正在清理，请稍后重试"})),
    )
        .into_response()
}

#[derive(Deserialize)]
struct ClearRequest {
    confirmed: bool,
}

async fn clear(
    State(service): State<Service>,
    headers: HeaderMap,
    Json(body): Json<ClearRequest>,
) -> Result<impl IntoResponse, api::ApiError> {
    let host = headers
        .get("host")
        .and_then(|h| h.to_str().ok())
        .and_then(|v| v.parse::<axum::http::uri::Authority>().ok());
    if !host.as_ref().is_some_and(|h| matches!(h.host(), "127.0.0.1" | "localhost")) {
        return Err(anyhow!("只能在本机清理数据").into());
    }
    if !body.confirmed {
        return Err(anyhow!("请先确认清除全部本机数据").into());
    }
    let (reply, done) = oneshot::channel();
    service
        .reset
        .try_send(Command::Reset(reply))
        .map_err(|_| anyhow!("清理正在进行，请稍后重试"))?;
    done.await?
        .context("清理未完成，请关闭占用数据文件的程序后重试")?;
    Ok(([("clear-site-data", "\"cache\"")], Json(json!({"ok":true}))))
}

fn finish_reset(dir: &Path) -> Result<()> {
    for name in [
        "notification-browser",
        "images",
        "domains",
        "logs",
        "zhihu-qa.db-wal",
        "zhihu-qa.db-shm",
        "zhihu-qa.db-journal",
        "zhihu-qa.db",
    ] {
        let path = dir.join(name);
        let meta = match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            other => other?,
        };
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 && meta.file_attributes() & 0x10 != 0 {
                fs::remove_dir(&path)?;
                continue;
            }
        }
        if meta.is_dir() && matches!(name, "images" | "domains" | "logs") {
            fs::remove_dir_all(&path)
        } else {
            fs::remove_file(&path)
        }
        .with_context(|| format!("无法清理 {name}"))?;
    }
    fs::remove_file(dir.join(MARKER))?;
    Ok(())
}

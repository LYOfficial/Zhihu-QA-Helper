use anyhow::{ensure, Context, Result};
use axum::{extract::State, Json};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;
use uuid::Uuid;

use crate::{
    api::R,
    db::Db,
    state::{AppState, Shared},
    tasks,
};

pub struct Pending {
    session: String,
    profile: String,
    job: String,
}

pub fn apply_installation(db: &mut Db, runtime: &Path) -> Result<Option<String>> {
    let stamp = std::fs::read_to_string(runtime.join("installation-id"))
        .context("无法读取本次安装标记，请重新运行安装包")?;
    Uuid::parse_str(stamp.trim()).context("安装标记无效，请重新运行安装包")?;
    let tx = db.conn.transaction()?;
    let previous: Option<String> = tx
        .query_row("SELECT stamp FROM installation WHERE id=1", [], |r| {
            r.get(0)
        })
        .optional()?;
    if previous.as_deref() == Some(stamp.trim()) {
        return Ok(None);
    }
    let old = tx
        .query_row(
            "SELECT oauth_session FROM account WHERE oauth_session<>''",
            [],
            |r| r.get(0),
        )
        .optional()?;
    tx.execute("UPDATE account SET cookie='',oauth_session='',oauth_expires_at=0,notification_profile='',login_notifications_checked=0", [])?;
    tx.execute("DELETE FROM onboarding_finished", [])?;
    let profiles = db.data_dir.join("notification-browser");
    match std::fs::remove_dir_all(&profiles) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            return Err(e).context("请关闭助手的知乎扫码窗口后重试")
        }
        _ => {}
    }
    tx.execute(
        "INSERT OR REPLACE INTO installation VALUES(1,?1)",
        [stamp.trim()],
    )?;
    tx.commit()?;
    Ok(old)
}

pub fn linked(conn: &rusqlite::Connection) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM active_account WHERE notification_profile<>'')",
        [],
        |r| r.get(0),
    )
}

pub async fn start(State(st): State<Shared>, Json(_): Json<Value>) -> R {
    let mut pending = st.notification_link.lock().await;
    let (session, account) = st
        .db
        .lock()
        .await
        .conn
        .query_row(
            "SELECT oauth_session,zhihu_id FROM active_account",
            [],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?
        .context("请先通过 OAuth 登录知乎账号")?;
    if let Some(flow) = pending.as_ref().filter(|flow| flow.session == session) {
        return Ok(Json(json!({"jobId":flow.job})));
    }
    let profile = Uuid::new_v4().to_string();
    let job = tasks::job_start(
        &st,
        "notification_login",
        None,
        "正在打开知乎官网扫码窗口",
    )
    .await;
    *pending = Some(Pending {
        session: session.clone(),
        profile: profile.clone(),
        job: job.clone(),
    });
    let id = job.clone();
    drop(pending);
    tokio::spawn(async move {
        let result = async {
            let body = json!({"profile":profile,"account":account});
            tasks::job_step(&st, &job, "打开扫码窗口", 0.05, "正在打开知乎登录页，请稍候。").await;
            tasks::agent_ok(&st.agent.post("/v1/notification-browser/open", &body).await?)?;
            tasks::job_step(&st, &job, "等待手机确认", 0.25, "请用知乎 App 扫码并在手机上确认。确认后，助手会自动核对账号。").await;
            let response = st.agent.post("/v1/notification-browser/connect", &body).await?;
            tasks::agent_ok(&response)?;
            ensure!(
                response["account"].as_str() == Some(&account),
                "扫码账号与当前 OAuth 账号不一致"
            );
            tasks::job_step(&st, &job, "扫码成功", 0.5, "已核对账号，正在保存网页登录状态。扫码窗口会自动关闭。").await;
            tasks::agent_ok(&st.agent.post("/v1/notification-browser/save", &body).await?)?;
            tasks::job_step(&st, &job, "验证邀请通知", 0.75, "扫码已成功，正在使用保存的登录状态试读邀请通知。你可以留在这里等待结果。").await;
            tasks::agent_ok(&st.agent.post("/v1/notification-browser/verify", &body).await?)?;
            let mut db = st.db.lock().await;
            let tx = db.conn.transaction()?;
            let old: String = tx
                .query_row(
                    "SELECT notification_profile FROM active_account WHERE oauth_session=?1",
                    [&session],
                    |r| r.get(0),
                )
                .optional()?
                .context("账号已切换，请重新扫码")?;
            tx.execute(
                "UPDATE account SET notification_profile=?2 WHERE oauth_session=?1",
                params![session, profile],
            )?;
            tx.execute("UPDATE questions SET metrics_attempted_at='' WHERE metrics_error<>'' AND status IN ('inbox','researching','pending_review')", [])?;
            tx.commit()?;
            Ok::<_, anyhow::Error>(old)
        }
        .await;
        let mut pending = st.notification_link.lock().await;
        let connected = result.is_ok();
        let cleanup = match result {
            Ok(old) => {
                tasks::job_end(&st, &job, true, "已连接当前账号的知乎邀请通知").await;
                (!old.is_empty() && old != profile).then_some(old)
            }
            Err(error) => {
                tasks::job_end(&st, &job, false, &error.to_string()).await;
                Some(profile)
            }
        };
        if pending.as_ref().is_some_and(|p| p.job == job) {
            *pending = None;
        }
        drop(pending);
        if let Some(profile) = cleanup {
            forget(&st, &profile).await;
        }
        if connected {
            tasks::sync_after_login(&st, Some(&session)).await;
        }
    });
    Ok(Json(json!({"jobId":id})))
}

pub async fn forget(st: &AppState, profile: &str) {
    let _ = st
        .agent
        .post(
            "/v1/notification-browser/forget",
            &json!({"profile":profile}),
        )
        .await;
}

pub async fn cancel(st: &AppState, session: &str) {
    let mut lock = st.notification_link.lock().await;
    if lock.as_ref().is_some_and(|p| p.session == session) {
        let flow = lock.take().unwrap();
        drop(lock);
        forget(st, &flow.profile).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reinstall_expires_both_sessions_but_keeps_settings() -> Result<()> {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let runtime = root.join("runtime");
        std::fs::create_dir_all(&runtime)?;
        let mut db = Db::open(&root)?;
        let marker = runtime.join("installation-id");
        std::fs::write(&marker, Uuid::new_v4().to_string())?;
        apply_installation(&mut db, &runtime)?;
        db.conn.execute_batch("INSERT INTO account(id,zhihu_id,cookie,oauth_session,oauth_expires_at,notification_profile)
            VALUES(1,'A','legacy','oauth',unixepoch()+3600,'browser');
            INSERT INTO onboarding_finished VALUES ('A');
            UPDATE model_config SET api_key='model-fixture';
            INSERT INTO zhihu_open_settings VALUES(1,'access-fixture',1,'A')")?;
        std::fs::create_dir(root.join("notification-browser"))?;
        assert!(apply_installation(&mut db, &runtime)?.is_none());
        assert!(linked(&db.conn)?);
        assert!(!tasks::onboarding_required(&db.conn)?);
        std::fs::write(marker, Uuid::new_v4().to_string())?;
        assert_eq!(
            apply_installation(&mut db, &runtime)?.as_deref(),
            Some("oauth")
        );
        assert!(!linked(&db.conn)? && !root.join("notification-browser").exists());
        let preserved: bool = db.conn.query_row(
            "SELECT
            (SELECT COUNT(*) FROM active_account)=0 AND (SELECT COUNT(*) FROM onboarding_finished)=0
            AND (SELECT cookie='' AND notification_profile='' FROM account)
            AND (SELECT api_key='model-fixture' FROM model_config)
            AND (SELECT access_secret='access-fixture' AND enabled FROM zhihu_open_settings)",
            [],
            |r| r.get(0),
        )?;
        assert!(preserved);
        drop(db);
        std::fs::remove_dir_all(root)?;
        Ok(())
    }
}

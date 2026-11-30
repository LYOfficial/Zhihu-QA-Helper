use anyhow::{anyhow, bail, ensure, Context, Result};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use std::{collections::BTreeMap, path::{Path, PathBuf}, sync::Mutex};

use crate::{db::Db, state::AppState, zhihu::{SignMode, ZhihuClient}};

pub const NO_SESSION: &str = "读取邀请需要知乎网页会话。请在设置中打开使用引导，用当前账号扫码连接通知后重试。";

#[derive(Deserialize)]
struct AccountFile {
    login: bool,
    cookies: BTreeMap<String, String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zhurl_file_requires_a_logged_in_session_and_safe_cookie_pairs() -> Result<()> {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        assert!(read_cookie(&path).is_err());
        for text in [r#"{"login":false,"cookies":{"z_c0":"fixture"}}"#,
            r#"{"login":true,"cookies":{}}"#,
            r#"{"login":true,"cookies":{"z_c0":"bad;value"}}"#] {
            std::fs::write(&path, text)?;
            assert!(read_cookie(&path).is_err());
        }
        std::fs::write(&path, r#"{"login":true,"cookies":{"z_c0":"fixture","d_c0":"device"}}"#)?;
        assert_eq!(read_cookie(&path)?, "d_c0=device; z_c0=fixture");
        std::fs::remove_file(path)?;
        Ok(())
    }
}

fn account_path() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from).filter(|path| path.is_absolute())
        .or_else(dirs::home_dir).map(|home| home.join(".zhihu-plus-plus").join("account.json"))
}

fn read_cookie(path: &Path) -> Result<String> {
    let content = match std::fs::read(path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => bail!(NO_SESSION),
        Err(_) => bail!("无法读取本机 zhurl 会话，请检查知乎++登录状态"),
    };
    let account: AccountFile = serde_json::from_slice(&content)
        .map_err(|_| anyhow!("本机 zhurl 会话格式无效，请在知乎++重新登录"))?;
    ensure!(account.login && account.cookies.get("z_c0").is_some_and(|v| !v.is_empty()), NO_SESSION);
    let mut pairs = Vec::new();
    for (key, value) in account.cookies {
        ensure!(!key.is_empty() && key.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
            && !value.bytes().any(|c| c.is_ascii_control() || c == b';'), "本机 zhurl 会话字段无效");
        pairs.push(format!("{key}={value}"));
    }
    Ok(pairs.join("; "))
}

#[derive(Default)]
pub struct ZhurlSession {
    verified: Mutex<Option<(String, String)>>,
    refresh: tokio::sync::Mutex<()>,
}

impl ZhurlSession {
    pub fn cookie(&self, session: &str) -> Option<String> {
        self.verified.lock().unwrap().as_ref()
            .filter(|(owner, _)| owner == session).map(|(_, cookie)| cookie.clone())
    }

    pub fn clear(&self) {
        *self.verified.lock().unwrap() = None;
    }

    pub fn can_read(&self, db: &Db) -> rusqlite::Result<bool> {
        Ok(db.conn.query_row("SELECT oauth_session, cookie<>'' OR notification_profile<>'' FROM active_account", [], |row| {
            let session: String = row.get(0)?;
            Ok(row.get::<_, bool>(1)? || self.verified.lock().unwrap().as_ref().is_some_and(|(s, _)| s == &session))
        }).optional()?.unwrap_or(false))
    }

    pub async fn refresh(&self, state: &AppState, session: &str) -> Result<()> {
        let _refresh = self.refresh.lock().await;
        let (account, has_legacy, mode) = {
            let db = state.db.lock().await;
            let (id, legacy) = db.conn.query_row(
                "SELECT zhihu_id, cookie<>'' FROM active_account WHERE oauth_session=?1", [session],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)),
            ).optional()?.context("知乎账号已切换，请重试")?;
            (id, legacy, crate::tasks::load_settings(&db).sign_mode)
        };
        let result = async {
            let path = account_path().context(NO_SESSION)?;
            let cookie = read_cookie(&path)?;
            if self.cookie(session).as_ref() == Some(&cookie) { return Ok(()); }
            self.clear();
            let client = ZhihuClient::new(cookie.clone(), SignMode::from_str(&mode))?;
            client.verify_account(&account).await?;
            let db = state.db.lock().await;
            crate::tasks::ensure_current_session(&db.conn, session)?;
            *self.verified.lock().unwrap() = Some((session.to_owned(), cookie));
            Ok(())
        }.await;
        if result.is_err() {
            self.clear();
            if has_legacy { return Ok(()); }
        }
        result
    }
}

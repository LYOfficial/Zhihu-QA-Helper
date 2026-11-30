use chrono::{DateTime, Days, FixedOffset, NaiveDate, Timelike, Utc};
use reqwest::blocking::Client;
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const REPO: &str = "LYOfficial/Zhihu-QA-Helper";
const WEBSITE: &str = "https://zhihu.ijune.cn/latest-release.json";
const CDN: &str =
    "https://cdn.jsdelivr.net/gh/LYOfficial/Zhihu-QA-Helper@main/docs/latest-release.json";
const GITHUB: &str = "https://api.github.com/repos/LYOfficial/Zhihu-QA-Helper/releases/latest";
const MIRRORS: [&str; 2] = ["https://gh-proxy.com/", "https://ghproxy.net/"];
const MAX_INSTALLER: u64 = 512 * 1024 * 1024;

#[derive(Deserialize)]
struct Index {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    state: String,
    size: u64,
    digest: Option<String>,
    browser_download_url: String,
}

#[derive(Clone)]
struct Release {
    version: Version,
    url: String,
    size: u64,
    sha256: String,
}

impl Index {
    fn windows_release(self) -> Option<Release> {
        let version = Version::parse(self.tag_name.strip_prefix('v')?).ok()?;
        if self.draft || self.prerelease || !version.pre.is_empty() || !version.build.is_empty() {
            return None;
        }
        let name = format!("Zhihu-QA-Helper_{version}_x64-setup.exe");
        let url = format!("https://github.com/{REPO}/releases/download/v{version}/{name}");
        let asset = self
            .assets
            .into_iter()
            .find(|a| a.name == name && a.state == "uploaded" && a.browser_download_url == url)?;
        let sha256 = asset.digest.as_deref()?.strip_prefix("sha256:")?;
        if !(1..=MAX_INSTALLER).contains(&asset.size)
            || sha256.len() != 64
            || !sha256.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return None;
        }
        Some(Release {
            version,
            url,
            size: asset.size,
            sha256: sha256.to_ascii_lowercase(),
        })
    }
}

fn read_index(client: &Client, url: &str) -> Option<Release> {
    let response = client
        .get(url)
        .header("Cache-Control", "no-cache")
        .send()
        .ok()?
        .error_for_status()
        .ok()?;
    let mut bytes = Vec::new();
    response.take(1_048_577).read_to_end(&mut bytes).ok()?;
    if bytes.len() > 1_048_576 {
        return None;
    }
    serde_json::from_slice::<Index>(&bytes)
        .ok()?
        .windows_release()
}

fn latest() -> Option<Release> {
    let client = Client::builder()
        .user_agent(concat!("Zhihu-QA-Helper/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(6))
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    std::thread::scope(|scope| {
        let site = scope.spawn(|| read_index(&client, WEBSITE));
        let official = read_index(&client, GITHUB);
        official.or_else(|| site.join().ok().flatten())
    })
    .or_else(|| read_index(&client, CDN))
}

#[derive(Default)]
pub(crate) struct Updater(Mutex<UpdateState>);

#[derive(Default)]
struct UpdateState {
    release: Option<Release>,
    progress: Option<u8>,
    error: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct Status {
    version: Option<String>,
    progress: Option<u8>,
    error: Option<String>,
}

#[tauri::command]
pub(crate) fn update_status(state: tauri::State<'_, Updater>) -> Status {
    let state = state.0.lock().unwrap();
    Status {
        version: state.release.as_ref().map(|r| r.version.to_string()),
        progress: state.progress,
        error: state.error.clone(),
    }
}

fn notify(app: &AppHandle) {
    let _ = app.emit_to("main", "desktop-update-changed", ());
}

#[tauri::command]
pub(crate) async fn clear_desktop_cache(window: tauri::WebviewWindow, state: tauri::State<'_, Updater>) -> Result<(), String> {
    let update = state.0.lock().unwrap();
    if update.progress.is_some() {
        return Err("正在安装更新，请在更新完成后清理数据".into());
    }
    let cache = window.app_handle().path().app_cache_dir().map_err(|_| "无法定位更新缓存")?.join("updates");
    match fs::remove_dir_all(cache) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("无法清除更新缓存：{e}")),
        _ => {}
    }
    drop(update);
    window.clear_all_browsing_data().map_err(|e| format!("无法清除桌面浏览缓存：{e}"))
}

fn scheduled_slot(now: DateTime<Utc>) -> (NaiveDate, u8) {
    let local = now.with_timezone(&FixedOffset::east_opt(8 * 3600).unwrap());
    let day = local.date_naive();
    match local.hour() {
        0..=9 => (day.checked_sub_days(Days::new(1)).unwrap(), 19),
        10..=18 => (day, 10),
        _ => (day, 19),
    }
}

pub(crate) fn start(app: AppHandle) {
    std::thread::spawn(move || {
        let current = Version::parse(env!("CARGO_PKG_VERSION")).unwrap();
        let mut last_slot = None;
        loop {
            let slot = scheduled_slot(Utc::now());
            if last_slot.is_none_or(|last| slot > last) {
                last_slot = Some(slot);
                if let Some(newest) = latest() {
                    let updater = app.state::<Updater>();
                    let mut state = updater.0.lock().unwrap();
                    if state.progress.is_none() {
                        let next = (newest.version > current).then_some(newest);
                        if state.release.as_ref().map(|r| &r.version)
                            != next.as_ref().map(|r| &r.version)
                        {
                            state.error = None;
                        }
                        state.release = next;
                        drop(state);
                        notify(&app);
                    }
                }
            }
            std::thread::sleep(Duration::from_secs(10));
        }
    });
}

fn verified_copy(
    mut input: impl Read,
    mut output: impl Write,
    release: &Release,
    mut progress: impl FnMut(u8),
) -> Result<(), String> {
    let mut hash = Sha256::new();
    let mut received = 0_u64;
    let mut buffer = [0_u8; 65536];
    loop {
        let count = input.read(&mut buffer).map_err(|_| "镜像下载中断")?;
        if count == 0 {
            break;
        }
        received += count as u64;
        if received > release.size {
            return Err("镜像文件大小与发布记录不符".into());
        }
        output
            .write_all(&buffer[..count])
            .map_err(|_| "无法写入更新缓存，请检查磁盘空间")?;
        hash.update(&buffer[..count]);
        progress((received * 99 / release.size) as u8);
    }
    if received != release.size || format!("{:x}", hash.finalize()) != release.sha256 {
        return Err("安装包大小或 SHA-256 与正式发布记录不符".into());
    }
    Ok(())
}

fn download(app: &AppHandle, release: &Release) -> Result<PathBuf, String> {
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法定位更新缓存")?
        .join("updates");
    fs::create_dir_all(&cache).map_err(|_| "无法创建更新缓存")?;
    let client = Client::builder()
        .user_agent("Zhihu-QA-Helper")
        .https_only(true)
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|_| "无法连接更新镜像")?;
    let updater = app.state::<Updater>();
    let mut error = String::new();
    for mirror in MIRRORS {
        let mut report = |percent| {
            let mut state = updater.0.lock().unwrap();
            if state.progress != Some(percent) {
                state.progress = Some(percent);
                drop(state);
                notify(app);
            }
        };
        report(0);
        let response = match client
            .get(format!("{mirror}{}", release.url))
            .send()
            .and_then(|r| r.error_for_status())
        {
            Ok(response) => response,
            Err(_) => {
                error = "无法连接下载镜像".into();
                continue;
            }
        };
        let mut temp = tempfile::NamedTempFile::new_in(&cache).map_err(|_| "无法创建下载文件")?;
        if let Err(reason) = verified_copy(response, temp.as_file_mut(), release, &mut report) {
            error = reason;
            continue;
        }
        temp.as_file().sync_all().map_err(|_| "无法保存更新文件")?;
        let path = cache.join("Zhihu-QA-Helper-update.exe");
        temp.persist(&path)
            .map_err(|_| "无法保存安装包，请稍后重试")?;
        return Ok(path);
    }
    Err(error)
}

fn launch_installer(path: &Path) -> Result<(), String> {
    let mut command = Command::new(path);
    command
        .args(["/P", "/UPDATE", "/R"])
        .arg(format!("/WAITPID={}", std::process::id()));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let exe = std::env::current_exe().map_err(|_| "无法定位当前安装目录")?;
        let dir = exe.parent().ok_or("无法定位当前安装目录")?;
        // NSIS 要求安装路径参数放在命令行末尾且不带引号
        command.raw_arg(format!("/D={}", dir.display()));
    }
    command.spawn().map_err(|_| "无法启动更新安装包，请重试")?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn install_update(app: AppHandle, version: String) -> Result<(), String> {
    let release = {
        let updater = app.state::<Updater>();
        let mut state = updater.0.lock().unwrap();
        if state.progress.is_some() {
            return Err("更新正在进行".into());
        }
        let release = state
            .release
            .as_ref()
            .filter(|r| r.version.to_string() == version)
            .cloned()
            .ok_or("发布版本已变化，请重新查看更新")?;
        state.progress = Some(0);
        state.error = None;
        release
    };
    notify(&app);
    let worker = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let path = download(&worker, &release)?;
        {
            let updater = worker.state::<Updater>();
            updater.0.lock().unwrap().progress = Some(100);
        }
        notify(&worker);
        launch_installer(&path)?;
        super::stop_core(&worker);
        worker.exit(0);
        Ok::<(), String>(())
    })
    .await
    .unwrap_or_else(|_| Err("更新任务未完成，请重试".into()));
    if let Err(error) = &result {
        let updater = app.state::<Updater>();
        let mut state = updater.0.lock().unwrap();
        state.progress = None;
        state.error = Some(error.clone());
        drop(state);
        notify(&app);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture() -> serde_json::Value {
        serde_json::from_str(include_str!("../../../docs/latest-release.json")).unwrap()
    }

    #[test]
    fn accepts_only_stable_repo_installers_with_an_independent_digest() {
        fn parse(value: serde_json::Value) -> Option<Release> {
            serde_json::from_value::<Index>(value)
                .unwrap()
                .windows_release()
        }
        let index = fixture();
        assert!(parse(index.clone()).is_some());
        for (key, value) in [
            ("draft", json!(true)),
            ("prerelease", json!(true)),
            ("tag_name", json!("v9.0.0-beta")),
        ] {
            let mut invalid = index.clone();
            invalid[key] = value;
            assert!(parse(invalid).is_none());
        }
        for (key, value) in [
            ("digest", json!(null)),
            (
                "browser_download_url",
                json!("https://example.org/file.exe"),
            ),
            ("size", json!(0)),
            ("state", json!("new")),
        ] {
            let mut invalid = index.clone();
            let asset = invalid["assets"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|a| a["name"].as_str().unwrap().ends_with(".exe"))
                .unwrap();
            asset[key] = value;
            assert!(parse(invalid).is_none());
        }
    }

    #[test]
    fn rejects_incomplete_extra_and_corrupted_downloads() {
        let mut release = serde_json::from_value::<Index>(fixture())
            .unwrap()
            .windows_release()
            .unwrap();
        release.size = 3;
        release.sha256 = format!("{:x}", Sha256::digest(b"abc"));
        for (input, ok) in [
            (&b"abc"[..], true),
            (&b"ab"[..], false),
            (&b"abcd"[..], false),
            (&b"abd"[..], false),
        ] {
            assert_eq!(
                verified_copy(input, Vec::new(), &release, |_| {}).is_ok(),
                ok
            );
        }
    }

    #[test]
    fn schedule_crosses_beijing_slots_and_catches_resume() {
        let slot = |time: &str| scheduled_slot(time.parse().unwrap());
        assert!(slot("2026-01-15T01:59:59Z") < slot("2026-01-15T02:00:00Z"));
        assert_eq!(slot("2026-01-15T02:00:00Z"), slot("2026-01-15T10:59:59Z"));
        assert!(slot("2026-01-15T10:59:59Z") < slot("2026-01-15T11:00:00Z"));
        assert_eq!(slot("2026-01-15T11:00:00Z"), slot("2026-01-16T01:59:59Z"));
    }
}

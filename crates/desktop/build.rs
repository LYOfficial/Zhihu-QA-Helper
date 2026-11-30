fn main() {
    let commands = tauri_build::AppManifest::new().commands(&["update_status", "install_update", "clear_desktop_cache"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("生成桌面应用权限失败");
}

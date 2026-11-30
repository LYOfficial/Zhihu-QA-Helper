"use client";

import React from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Modal } from "./ui";

type UpdateStatus = { version: string | null; progress: number | null; error: string | null };

export default function DesktopUpdate() {
  const [status, setStatus] = React.useState<UpdateStatus | null>(null);
  const [dismissed, setDismissed] = React.useState<string | null>(null);
  const [starting, setStarting] = React.useState(false);
  const [requestError, setRequestError] = React.useState("");

  React.useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window) || window.location.origin !== "http://127.0.0.1:18787") return;
    let active = true;
    let sequence = 0;
    async function refresh() {
      const call = ++sequence;
      try {
        const next = await invoke<UpdateStatus>("update_status");
        if (active && call === sequence) setStatus(next);
      } catch (error) {
        console.error("无法读取桌面更新状态", error);
      }
    }
    const subscriptions = [
      listen("desktop-update-changed", refresh),
      listen("desktop-opened", () => { if (active) { setDismissed(null); void refresh(); } }),
    ];
    void Promise.allSettled(subscriptions).then(() => { if (active) void refresh(); });
    return () => {
      active = false;
      subscriptions.forEach(subscription => { void subscription.then(stop => stop()).catch(() => {}); });
    };
  }, []);

  if (!status?.version || status.version === dismissed) return null;
  const version = status.version;
  const busy = starting || status.progress !== null;
  async function install() {
    if (busy) return;
    setStarting(true);
    setRequestError("");
    try {
      await invoke("install_update", { version });
    } catch (error) {
      setRequestError(String(error));
    } finally {
      setStarting(false);
    }
  }

  return <Modal title={"发现新版本 v" + version} dismissible={!busy}
    onClose={() => { if (!busy) { setDismissed(version); setRequestError(""); } }}>
    <p>更新后会自动安装并重新打开软件。请先保存正在编辑的内容。</p>
    {busy && <div role="status">
      <p>{status.progress === 100 ? "正在启动安装程序…" : "正在从镜像下载安装包…"}</p>
      <progress aria-label="下载进度" value={status.progress ?? 0} max={100} /> {status.progress ?? 0}%
    </div>}
    {(status.error || requestError) && <p role="alert">{status.error || requestError}</p>}
    <div className="dialog-actions">
      <button className="btn" disabled={busy} onClick={() => { setDismissed(version); setRequestError(""); }}>稍后提醒</button>
      <button className="btn btn-primary" disabled={busy} onClick={() => void install()}>
        {busy ? "正在更新" : status.error || requestError ? "重试更新" : "立即更新"}
      </button>
    </div>
  </Modal>;
}

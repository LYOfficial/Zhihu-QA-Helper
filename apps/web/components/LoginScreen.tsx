"use client";

import React from "react";
import { api, toast } from "@/lib/api";
import { ElapsedTime, IconExternal, Spinner } from "./ui";

export default function LoginScreen({
  onSuccess,
}: {
  onSuccess: () => void;
}) {
  const [phase, setPhase] = React.useState<"idle" | "pending" | "exchanging" | "complete">("idle");
  const [startedAt, setStartedAt] = React.useState(0);
  const waiting = phase === "pending" || phase === "exchanging";
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");

  React.useEffect(() => {
    if (!waiting) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const { status } = await api.post<{ status: string }>("/api/session/oauth/poll");
        if (!active) return;
        if (status === "pending" || status === "exchanging") {
          setPhase(status);
          setError("");
          timer = setTimeout(poll, 1500);
          return;
        }
        if (status === "complete") {
          setPhase("complete");
          toast("知乎授权成功", "ok");
          onSuccess();
        } else {
          setPhase("idle");
          setError(status === "cancelled" ? "已取消知乎授权，可重新登录。" :
            status === "expired" ? "授权等待已结束，请重新发起登录。" : "知乎授权或账号验证失败，请重试。");
        }
      } catch (e) {
        if (!active) return;
        setError(e instanceof Error ? e.message : "暂时无法检查授权状态。");
        timer = setTimeout(poll, 2500);
      }
    }
    timer = setTimeout(poll, 1500);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [waiting, onSuccess]);

  async function authorize() {
    setBusy(true);
    setStartedAt(Date.now());
    setError("");
    try {
      await api.post("/api/session/oauth/start");
      setPhase("pending");
    } catch (e) {
      setError(e instanceof Error ? e.message : "无法打开知乎授权页。");
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    setPhase("idle");
    setBusy(true);
    setError("");
    try {
      await api.post("/api/session/oauth/cancel");
      onSuccess();
    } catch (e) {
      setError(e instanceof Error ? e.message : "无法取消，请重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <div className="login-brand">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="login-logo" src="/logo.svg" alt="" width={76} height={76} />
        <h1>知乎答主助手</h1>
        <p>发现值得回答的问题，查资料，写初稿。</p>
      </div>
      <div className="login-card">
        {phase !== "idle" ? (
          <>
            <div className="login-waiting">
              <Spinner /><span role="status">{phase === "complete" ? "登录成功，正在进入助手…" :
                phase === "exchanging" ? "已收到知乎授权，正在验证账号…" : "请在浏览器完成知乎授权"}</span>
              <ElapsedTime since={startedAt} />
            </div>
            {phase === "complete" ? <button className="btn btn-block" onClick={onSuccess}>重新读取登录状态</button> :
              <button className="btn btn-block" onClick={cancel}>取消授权等待</button>}
          </>
        ) : (
          <button className="btn btn-primary btn-block" disabled={busy} onClick={authorize}>
            {busy ? <Spinner /> : <IconExternal size={16} />} {busy ? "正在处理，请稍候…" : "使用知乎账号登录"}
          </button>
        )}
        {error && <div className="login-err" role="alert">{error}</div>}
      </div>
    </main>
  );
}

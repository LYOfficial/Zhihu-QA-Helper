"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import React from "react";
import {
  getMode,
  onModeChange,
  probe,
  registerToast,
  type Mode,
} from "@/lib/api";
import { api } from "@/lib/api";
import { useLoad } from "@/lib/hooks";
import { getTheme, saveTheme, paperPages, ThemeContext, type Theme } from "@/lib/theme";
import type { Health, Session, Settings, StatsOverview } from "@/lib/types";
import LoginScreen from "./LoginScreen";
import Onboarding from "./Onboarding";
import {
  IconChart,
  IconCheckCircle,
  IconDesk,
  IconGlobe,
  IconInbox,
  IconQuill,
  IconSliders,
  IconSpark,
  IconUser,
  Seal,
} from "./ui";

type Toast = { id: number; msg: string; kind: "ok" | "err" | "info" };

function WindowTitlebar({ compact }: { compact: boolean }) {
  const [maximized, setMaximized] = React.useState(false);
  const isTauriRuntime =
    typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

  async function getAppWindow() {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    return getCurrentWindow();
  }

  React.useEffect(() => {
    if (!isTauriRuntime) return;
    void getAppWindow()
      .then((w) => w.isMaximized())
      .then(setMaximized)
      // IPC 被拒绝时顶栏会整体失效且毫无提示，这里必须留下可查的痕迹。
      .catch((error) => {
        console.error("窗口控制不可用：请检查 capabilities/default.json 是否覆盖当前窗口来源", error);
        setMaximized(false);
      });
  }, [isTauriRuntime]);

  // 只走 window 插件的官方命令：窗口来源是远程 URL（127.0.0.1:8787）时，
  // 应用自定义命令必须挂在 app 级 ACL 上才可能被放行，实际会被判为
  // “not allowed. Plugin not found”，所以这里不再使用自定义命令。
  async function onMinimize() {
    if (!isTauriRuntime) return;
    try {
      await (await getAppWindow()).minimize();
    } catch (error) {
      console.error("窗口最小化失败", error);
    }
  }

  async function onToggleMaximize() {
    if (!isTauriRuntime) return;
    try {
      const appWindow = await getAppWindow();
      const next = !(await appWindow.isMaximized());
      if (next) await appWindow.maximize();
      else await appWindow.unmaximize();
      setMaximized(await appWindow.isMaximized());
    } catch (error) {
      console.error("窗口最大化切换失败", error);
    }
  }

  async function onClose() {
    if (!isTauriRuntime) return;
    try {
      await (await getAppWindow()).close();
    } catch (error) {
      console.error("窗口关闭失败", error);
    }
  }

  return (
    <header className="app-titlebar">
      <div className="app-titlebar-drag" data-tauri-drag-region onDoubleClick={compact ? undefined : () => void onToggleMaximize()}>
        <Link href="/" className="app-titlebar-brand" onClick={(event) => event.preventDefault()}>
          <span className="mark">
            {/* 使用项目蓝色 Logo，避免标题栏继续显示旧印章图标 */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/logo.svg" alt="" />
          </span>
          <span>知乎答主助手</span>
        </Link>
      </div>
      <div className="app-window-actions">
        <button type="button" aria-label="最小化" onPointerDown={(event) => { event.preventDefault(); event.stopPropagation(); void onMinimize(); }}>−</button>
        {!compact && <button type="button" aria-label={maximized ? "还原" : "最大化"} onPointerDown={(event) => { event.preventDefault(); event.stopPropagation(); void onToggleMaximize(); }}>
          {maximized ? "❐" : "□"}
        </button>}
        <button type="button" className="close" aria-label="关闭" onPointerDown={(event) => { event.preventDefault(); event.stopPropagation(); void onClose(); }}>×</button>
      </div>
    </header>
  );
}

function DesktopFrame({ children, compact = false }: { children: React.ReactNode; compact?: boolean }) {
  return (
    <div className="app-window" data-compact={compact}>
      <WindowTitlebar compact={compact} />
      {children}
    </div>
  );
}

const GROUPS = [
  {
    label: "工作台",
    items: [
      { href: "/", label: "概览", icon: IconDesk, badge: "" },
      { href: "/inbox", label: "问题收件箱", icon: IconInbox, badge: "inbox" },
      { href: "/desk", label: "写作台", icon: IconQuill, badge: "pending" },
      { href: "/answers", label: "历史作答", icon: IconCheckCircle, badge: "" },
    ],
  },
  {
    label: "配置",
    items: [
      { href: "/profile", label: "领域画像", icon: IconSpark, badge: "" },
      { href: "/sources", label: "资料来源", icon: IconGlobe, badge: "" },
      { href: "/stats", label: "活动统计", icon: IconChart, badge: "" },
      { href: "/settings", label: "设置", icon: IconSliders, badge: "" },
    ],
  },
];

function Boot({ text }: { text: string }) {
  return (
    <div className="boot">
      <div className="boot-inner">
        <span className="mark">
          <Seal size={40} />
        </span>
        <div>{text}</div>
      </div>
    </div>
  );
}

function Offline({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="boot">
      <div className="offline-card">
        <h2>内核没有响应</h2>
        <p>
          界面进程还活着，但本地内核（127.0.0.1:8787）没有应答。
          常见原因是内核被安全软件拦下，或者同时开了多个实例。
        </p>
        <button className="btn btn-primary" onClick={onRetry}>
          重新连接
        </button>
        <p style={{ marginTop: 14, fontSize: 11, color: "var(--ink-4)" }}>
          仍然失败请退出软件重开；日志在 data/logs/core.log
        </p>
      </div>
    </div>
  );
}

export default function Shell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [showGuide, setShowGuide] = React.useState(false);
  const [mode, setMode] = React.useState<Mode>(getMode());
  const [theme, setTheme] = React.useState<Theme>("zhihu");
  const [toasts, setToasts] = React.useState<Toast[]>([]);
  const seq = React.useRef(0);

  const session = useLoad<Session>(() => api.get("/api/session"));
  const settings = useLoad<Settings>(() => api.get("/api/settings"));
  const health = useLoad<Health>(() => api.get("/api/health"));
  const stats = useLoad<StatsOverview>(() => api.get("/api/stats/overview"));
  React.useEffect(() => {
    const channel = new BroadcastChannel("zhihu-qa-local-data");
    channel.onmessage = (event) => {
      if (event.data === "cleared") {
        sessionStorage.clear();
        window.location.replace("/");
      }
    };
    return () => channel.close();
  }, []);
  React.useEffect(() => {
    const replay = () => setShowGuide(true);
    window.addEventListener("zhihu-show-onboarding", replay);
    return () => window.removeEventListener("zhihu-show-onboarding", replay);
  }, []);

  React.useEffect(() => {
    probe().then(setMode);
    return onModeChange(setMode);
  }, []);

  React.useEffect(() => {
    const stored = getTheme();
    setTheme(stored);
    document.documentElement.dataset.theme = stored;
  }, []);

  function changeTheme(next: Theme) {
    setTheme(next);
    saveTheme(next);
    document.documentElement.dataset.theme = next;
  }

  React.useEffect(() => {
    registerToast((msg, kind = "info") => {
      const id = ++seq.current;
      setToasts((t) => [...t, { id, msg, kind }]);
      setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4200);
    });
  }, []);

  React.useEffect(() => {
    if (typeof window === "undefined" || window.sessionStorage.getItem("zhihu-qa-helper-model-catalog-synced")) return;
    void api.get("/api/model/catalog")
      .then(() => window.sessionStorage.setItem("zhihu-qa-helper-model-catalog-synced", "1"))
      .catch((error) => console.error("首次启动同步模型库失败", error));
  }, []);

  React.useEffect(() => {
    const refreshSettings = () => settings.reload(true);
    window.addEventListener("zhihu-settings-updated", refreshSettings);
    return () => window.removeEventListener("zhihu-settings-updated", refreshSettings);
  }, [settings.reload]);

  const refreshAll = React.useCallback(() => {
    session.reload(true);
    health.reload(true);
    stats.reload(true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  React.useEffect(() => {
    window.addEventListener("zhihu-session-updated", refreshAll);
    return () => window.removeEventListener("zhihu-session-updated", refreshAll);
  }, [refreshAll]);

  React.useEffect(() => {
    if (!session.data?.loggedIn || !session.data.expiresAt) return;
    const untilExpiry = Date.parse(session.data.expiresAt) - Date.now();
    const timer = setTimeout(() => session.reload(true), Math.max(1000, Math.min(untilExpiry, 60_000)));
    return () => clearTimeout(timer);
  }, [session.data, session.reload]);

  const loggedIn = session.data?.loggedIn;
  const previousLoginLayout = React.useRef<boolean | undefined>(undefined);
  React.useEffect(() => {
    if (loggedIn === undefined || !("__TAURI_INTERNALS__" in window)) return;
    const previous = previousLoginLayout.current;
    previousLoginLayout.current = loggedIn;
    if (previous === loggedIn || (previous === undefined && loggedIn)) return;
    void (async () => {
      const { getCurrentWindow, LogicalSize } = await import("@tauri-apps/api/window");
      const appWindow = getCurrentWindow();
      if (!loggedIn && await appWindow.isMaximized()) await appWindow.unmaximize();
      await appWindow.setMaximizable(loggedIn);
      await appWindow.setMinSize(loggedIn ? new LogicalSize(820, 580) : new LogicalSize(360, 430));
      await appWindow.setSize(loggedIn ? new LogicalSize(1280, 840) : new LogicalSize(480, 520));
      await appWindow.center();
    })().catch((error) => console.error("无法调整应用窗口大小", error));
  }, [loggedIn]);

  async function retry() {
    const m = await probe();
    setMode(m);
    if (m === "live") refreshAll();
  }

  const active = (href: string) =>
    href === "/" ? pathname === "/" : pathname.startsWith(href);

  const toastHost = (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className="toast" data-kind={t.kind}>
          {t.kind === "ok" ? "✓" : t.kind === "err" ? "!" : "·"} {t.msg}
        </div>
      ))}
    </div>
  );

  if (mode === "unknown") return <DesktopFrame compact><Boot text="正在唤起本地内核…" /></DesktopFrame>;
  if (mode === "offline") return <DesktopFrame compact><Offline onRetry={retry} /></DesktopFrame>;
  if (session.loading && !session.data) return <DesktopFrame compact><Boot text="正在读取登录状态…" /></DesktopFrame>;

  if (!session.data?.loggedIn) {
    return (
      <DesktopFrame compact>
        <LoginScreen
          onSuccess={refreshAll}
        />
        {toastHost}
      </DesktopFrame>
    );
  }

  const pending = stats.data?.pendingReview ?? 0;
  const inbox = stats.data?.inbox ?? 0;
  const user = session.data.user;
  const paperTheme = theme === "paper";

  return (
    <DesktopFrame>
    <ThemeContext.Provider value={theme}>
    <div className="app">
      <aside className="side">
        <div className="side-scroll">
          {GROUPS.map((g) => (
            <div className="side-group" key={g.label}>
              <div className="side-group-label">{paperTheme ? (g.label === "工作台" ? "御前" : "典务") : g.label}</div>
              {g.items.map((it) => {
                const Icon = it.icon;
                const label = paperTheme ? paperPages[it.label] : it.label;
                const n =
                  it.badge === "pending" ? pending : it.badge === "inbox" ? inbox : 0;
                return (
                  <Link
                    key={it.href}
                    href={it.href}
                    className="side-item"
                    aria-label={label}
                    title={label}
                    data-active={active(it.href)}
                  >
                    <Icon size={16} />
                    <span>{label}</span>
                    {n > 0 && <span className="badge">{n}</span>}
                  </Link>
                );
              })}
            </div>
          ))}
        </div>

        <div className="side-account">
          <Link href="/settings" className="acct">
            <span className="acct-avatar">
              {user?.avatarUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={user.avatarUrl} alt="" />
              ) : (
                <IconUser size={14} />
              )}
            </span>
            <span className="acct-meta">
              <span className="acct-name">{user?.name || "已登录"}</span>
              <span className="acct-state" data-on={!!(session.data?.canSyncNotifications && settings.data?.autoSync)}>
                <i />
                {session.data?.canSyncNotifications && settings.data?.autoSync ? (paperTheme ? "值守中" : "自动同步中") : "定时同步已关闭"}
              </span>
            </span>
          </Link>
          <button
            className="theme-toggle"
            onClick={() => changeTheme(paperTheme ? "zhihu" : "paper")}
            title={paperTheme ? "切换到现代主题" : "切换到纸质主题"}
          >
            <span className="theme-swatch" data-theme={theme} />
            <span>{paperTheme ? "古典纸质" : "知乎现代"}</span>
            <span className="theme-toggle-arrow">切换</span>
          </button>
        </div>
      </aside>

      <div className="main">
        <div className="page-scroll">{children}</div>

        <div className="statusbar">
          <span className="sb" data-ok={health.data?.ok}>
            <i />
            内核
          </span>
          <span className="sb" data-ok={health.data?.agent}>
            <i />
            智能体
          </span>
          <span className="sep" />
          <span>{pending > 0 ? `${pending} 篇${paperTheme ? "候批" : "待定稿"}` : (paperTheme ? "案头已清" : "没有待定稿的回答")}</span>
          <span className="sep" />
          <span>v{health.data?.version ?? "0.1.3"}</span>
          <span className="grow" />
          <span className="path" title={health.data?.dataDir}>
            {health.data?.dataDir}
          </span>
        </div>
      </div>

      {(showGuide || session.data.onboardingRequired) && <Onboarding key={user?.id} account={user} notificationLinked={session.data.notificationLinked} onExit={async (path) => {
        await session.reload(true);
        setShowGuide(false);
        void stats.reload(true);
        if (path) router.push(path);
      }} />}
      {toastHost}
    </div>
    </ThemeContext.Provider>
    </DesktopFrame>
  );
}

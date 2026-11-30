"use client";

import { useThemeCopy } from "@/lib/theme";

import React from "react";
import ProfileAnalysis from "./ProfileAnalysis";
import { api } from "@/lib/api";
import { useLoad } from "@/lib/hooks";
import type { Job, Question, Session, Settings, WritingMode } from "@/lib/types";
import SettingsContent, { WritingModePicker, ZhihuOpenSection } from "./SettingsContent";
import { ElapsedTime, IconArrowRight, IconCheck, IconCompass, IconInbox, IconQuill, IconSliders, IconSpark, Modal, Spinner } from "./ui";

const allSteps = [
  { key: "notifications", title: "扫码连接邀请通知（必填）", icon: IconInbox, text: "用知乎 App 扫描官网窗口里的二维码，在手机上确认登录。助手会用这个账号读取邀请通知、原题数据和你在创作中心的作答统计。" },
  { key: "model", title: "连接大模型", icon: IconSpark, text: "选择平台和模型，填入 API Key。先测试连接，再保存配置。画像分析与拟稿都需要可用的模型。" },
  { key: "open", title: "知乎 Access Secret（选填）", icon: IconCompass, text: "填写并启用后，可用知乎开放平台搜索问题、读取作答数据并分析领域画像。已有配置可以直接沿用。" },
  { key: "mode", title: "选择写作方式", icon: IconSliders, text: "让助手完成从选题到初稿，或由你把握判断和解答方向。以后也可以在设置里切换。" },
  { key: "profile", title: "分析领域画像", icon: IconSpark, text: "助手会参考你的历史回答与文章，总结擅长的主题和常用写法。没有历史作品也能跳过，稍后手动填写领域。" },
  { key: "sync", title: "同步问题", icon: IconInbox, text: "取回最近三天的邀请和推荐，先排除已答问题。这一步只收题，不自动生成初稿。" },
  { key: "draft", title: "试写第一份初稿", icon: IconQuill, text: "选一道题，写下想保留的判断与理由。助手会查资料并起草，结果留在写作台，不会自动发布。" },
];

export default function Onboarding({ account, notificationLinked, onExit }: { account: Session["user"]; notificationLinked: boolean; onExit: (path?: string) => void }) {
  const t = useThemeCopy();
  const [step, setStep] = React.useState(0);
  const [job, setJob] = React.useState<Job | null>(null);
  const [linked, setLinked] = React.useState(notificationLinked);
  React.useEffect(() => { setLinked(notificationLinked); }, [notificationLinked]);
  const [starting, setStarting] = React.useState(false);
  const [pollDelayed, setPollDelayed] = React.useState(false);
  const [savingMode, setSavingMode] = React.useState(false);
  const [modeChoice, setModeChoice] = React.useState<WritingMode | null>(null);
  const [finishing, setFinishing] = React.useState(false);
  const [error, setError] = React.useState("");
  const [choice, setChoice] = React.useState("");
  const [direction, setDirection] = React.useState("");
  const config = useLoad<Settings>(() => api.get("/api/settings"));
  const inbox = useLoad<{ questions: Question[] }>(() => api.get("/api/questions"), [step, job?.state === "done"]);
  const candidates = (inbox.data?.questions ?? []).filter((question) => question.status === "inbox" && !question.hasDraft);
  const question = candidates.find((item) => item.id === choice) ?? candidates[0];
  const needsDirection = config.data?.writingMode === "subjective" && question?.bucket === "selected"
    && !["imported", "discovered"].includes(question.source);
  const activeQuestion = job?.kind === "research" ? job.questionId : null;
  const steps = allSteps;
  const current = steps[Math.min(step, steps.length - 1)];
  const Icon = current.icon;

  React.useEffect(() => {
    if (job?.state !== "running") return;
    const jobId = job.id;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await api.get<Job>(`/api/jobs/${jobId}`, AbortSignal.timeout(8000));
        if (!alive) return;
        setPollDelayed(false);
        setJob(next);
        if (next.kind === "notification_login" && next.state === "done") {
          setLinked(true);
          window.dispatchEvent(new Event("zhihu-session-updated"));
        }
        if (next.state !== "running") return;
      } catch {
        if (!alive) return;
        setPollDelayed(true);
      }
      timer = setTimeout(poll, 900);
    }
    void poll();
    return () => { alive = false; clearTimeout(timer); };
  }, [job?.id, job?.state]);

  async function run(path: string, kind: Job["kind"], body?: object, questionId?: string) {
    setStarting(true);
    setError("");
    setPollDelayed(false);
    setJob(null);
    try {
      const result = await api.post<{ jobId: string }>(path, body);
      const scan = kind === "notification_login";
      setJob({ id: result.jobId, kind, questionId: questionId ?? null, state: "running", stage: scan ? "打开扫码窗口" : "准备", message: scan ? "正在打开知乎登录页，请稍候。" : "正在启动…",
        startedAt: new Date().toISOString(), finishedAt: null, progress: 0 });
    } catch (error) {
      setError(error instanceof Error ? error.message : "任务未能启动");
    } finally {
      setStarting(false);
    }
  }

  async function saveMode(writingMode: WritingMode) {
    setModeChoice(writingMode);
    setSavingMode(true);
    setError("");
    try {
      await api.put("/api/settings", { writingMode });
      await config.reload(true);
      window.dispatchEvent(new Event("zhihu-settings-updated"));
    } catch (error) {
      setModeChoice(null);
      setError(error instanceof Error ? error.message : "无法保存模式");
    } finally {
      setSavingMode(false);
    }
  }

  function move(next: number) {
    setStep(next);
    setError("");
    setJob(null);
  }

  async function finish(path?: string) {
    if (finishing || !linked) return;
    setFinishing(true);
    try {
      await api.post("/api/session/onboarding/finish");
      onExit(path);
    } catch (error) {
      setError(error instanceof Error ? error.message : "暂时无法保存引导进度");
      setFinishing(false);
    }
  }

  const running = starting || job?.state === "running";
  const notificationStep = current.key === "notifications";
  return <Modal title="欢迎使用知乎答主助手" width={760} dismissible={false} onClose={() => void finish()}>
    <div className="setup-steps" aria-label={`第 ${step + 1} 步，共 ${steps.length} 步`}>
      {steps.map((item, index) => <span key={item.title} title={item.title} data-current={index === step} data-past={index < step} />)}
    </div>
    <section key={step} className="setup-step">
      <div className="setup-heading"><span className="setup-icon"><Icon size={23} /></span><div>
        <small>第 {step + 1} 步 / 共 {steps.length} 步</small><h4>{current.title}</h4>
      </div></div>
      {(!notificationStep || (!running && !linked && !job)) && <p className="setup-description">{current.key === "draft" ? t(current.text,"选一件奏章，写下批答思路。翰林院查证拟稿后呈到御批案，由你定稿并手动发布。") : current.text}</p>}
      {current.key === "notifications" && <div className="setup-fields">
        <strong>{linked ? "已连接账号" : "当前账号"} · {account?.name}</strong>
        {starting && <div role="status"><Spinner /> 正在启动扫码连接…</div>}
        {!running && <div><button className="btn btn-primary" onClick={() => void run("/api/session/notifications/connect", "notification_login")}>
          {job?.state === "failed" ? "重新扫码" : linked ? "重新扫码连接" : "打开知乎官网扫码"}
        </button></div>}
      </div>}
      {current.key === "model" && <SettingsContent embeddedModel />}
      {current.key === "open" && <ZhihuOpenSection account={account} />}
      {current.key === "mode" && (config.data ? <WritingModePicker value={modeChoice ?? config.data.writingMode ?? "automatic"} onChange={saveMode} disabled={savingMode} /> : <Spinner />)}
      {current.key === "profile" && <ProfileAnalysis label="分析我的画像" disabled={running || job?.state === "done"}
        onStart={request => void run("/api/profile/analyze", "profile", request)} />}
      {current.key === "sync" && <button className="btn btn-primary" disabled={running || job?.state === "done"} onClick={() => void run("/api/questions/sync/recent", "sync", { selectOnly: true })}>
        同步近 3 天
      </button>}
      {current.key === "draft" && !activeQuestion && (question ? <div className="setup-fields">
        <div className="field"><label htmlFor="setup-question">试写题目</label><select className="select" id="setup-question" value={question.id} disabled={running}
          onChange={(event) => { setChoice(event.target.value); setDirection(""); }}>
          {candidates.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></div>
        <div className="field"><label htmlFor="setup-direction">你的判断与解答方向{needsDirection ? "（必填）" : "（可选）"}</label>
          <textarea id="setup-direction" className="input import-text" rows={3} maxLength={6000} value={direction} disabled={running}
            placeholder="我倾向于……，主要因为……" onChange={(event) => setDirection(event.target.value)} /></div>
        <button className="btn btn-primary" disabled={running || (needsDirection && !direction.trim())} onClick={() => void run(
          `/api/questions/${question.id}/research`, "research", direction.trim() ? { direction } : undefined, question.id)}>生成试写初稿</button>
      </div> : <p className="hint">{inbox.loading ? "正在读取收件箱…" : "收件箱暂无可试写的问题。完成引导后可以导入题目，或主动找题。"}</p>)}
      {job && <div className="setup-job" role="status">
        <div className="setup-job-heading"><strong>{job.state === "failed" ? (notificationStep ? "邀请通知连接失败" : "未完成") : job.state === "done" ? (notificationStep ? "邀请通知已连接" : "已完成") : job.stage}</strong>
          {notificationStep && job.state === "running" && <ElapsedTime since={Date.parse(job.startedAt)} />}</div>
        {job.state === "running" && <progress max={1} value={job.progress} aria-label="任务进度" aria-valuetext={job.stage} />}
        <span>{job.message}</span>
        {notificationStep && pollDelayed && job.state === "running" && <span className="hint">暂时无法读取最新进度，正在重试。</span>}
        {job.state === "failed" && activeQuestion && <button className="btn btn-sm" onClick={() => void finish(`/desk?id=${activeQuestion}`)}>{t("去写作台继续","回御批案继续")}</button>}
      </div>}
      {error && <p className="hint" role="alert">{error}</p>}
    </section>
    <div className="setup-footer">
      {linked ? <button className="btn btn-ghost" disabled={finishing} onClick={() => void finish()}>跳过其余步骤</button>
        : <button className="btn btn-ghost" disabled={finishing} onClick={async () => {
          setFinishing(true);
          try { await api.post("/api/session/logout"); window.dispatchEvent(new Event("zhihu-session-updated")); }
          catch (e) { setError(e instanceof Error ? e.message : "退出失败"); setFinishing(false); }
        }}>退出当前账号</button>}
      <div className="dialog-actions">
        {step > 0 && <button className="btn" disabled={finishing || starting || savingMode} onClick={() => move(step - 1)}>上一步</button>}
        {step < steps.length - 1 ? <button className="btn btn-primary" disabled={finishing || starting || savingMode || (current.key === "notifications" && (!linked || running))} onClick={() => move(step + 1)}>
          {running && !notificationStep ? "任务继续，进入下一步" : "下一步"} <IconArrowRight size={14} />
        </button> : <button className="btn btn-primary" disabled={finishing} onClick={() => void finish(activeQuestion ? `/desk?id=${activeQuestion}` : "/inbox")}>
          <IconCheck size={14} /> {activeQuestion ? t("前往写作台","前往御批案") : "完成引导"}
        </button>}
      </div>
    </div>
  </Modal>;
}

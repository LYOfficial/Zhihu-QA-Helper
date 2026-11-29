"use client";

import { useThemeCopy } from "@/lib/theme";

import React from "react";
import { useSearchParams } from "next/navigation";
import MemorialRow from "@/components/MemorialRow";
import ImportQuestions from "@/components/ImportQuestions";
import {
  Empty,
  IconSearch,
  Modal,
} from "@/components/ui";
import { api, toast } from "@/lib/api";
import { questionOpportunity } from "@/lib/creator-metrics";
import { clearDraftRecovery } from "@/lib/draft-recovery";
import { useLoad, usePoll } from "@/lib/hooks";
import type { DomainCount, Job, Question, Session } from "@/lib/types";

function Inbox() {
  const t = useThemeCopy();
  const params = useSearchParams();
  const view = params.get("view");
  const startTab = view === "selected" || view === "pending_review" ? view : "todo";
  const [tab, setTab] = React.useState<string>(startTab);
  const [more, setMore] = React.useState(false);
  const [page, setPage] = React.useState(0);
  React.useEffect(() => { setTab(startTab); }, [startTab]);
  const [domain, setDomain] = React.useState("all");
  const [kw, setKw] = React.useState("");
  const [sort, setSort] = React.useState("fit");
  const [confirmDismiss, setConfirmDismiss] = React.useState<Question | null>(null);
  const [restoring, setRestoring] = React.useState(false);
  const [syncJob, setSyncJob] = React.useState<Job | null>(null);
  const [starting, setStarting] = React.useState(false);
  const [metricsJobId, setMetricsJobId] = React.useState<string | null>(null);
  const [metricsJob, setMetricsJob] = React.useState<Job | null>(null);

  const qs = useLoad<{ questions: Question[]; domains: DomainCount[]; metricsJobId: string | null }>(() =>
    api.get("/api/questions?status=all")
  );
  const session = useLoad<Session>(() => api.get("/api/session"));
  const canSync = session.data?.canSyncNotifications;
  const { reload } = qs;
  usePoll(() => void reload(true), 5000, true);
  const all = qs.data?.questions ?? [];
  const domains = qs.data?.domains ?? [];
  const activeMetricsJob = metricsJobId ?? qs.data?.metricsJobId;
  const refreshingMetrics = Boolean(activeMetricsJob && (metricsJob?.id !== activeMetricsJob || metricsJob.state === "running"));

  const refreshMetrics = React.useCallback(async (missingOnly: boolean) => {
    try {
      const result = await api.post<{ jobId: string | null }>("/api/questions/metrics/sync", { missingOnly });
      if (result.jobId) setMetricsJobId(result.jobId);
      else if (!missingOnly) toast("收件箱没有可刷新数据的待答问题");
    } catch (error) {
      if (!missingOnly) toast(error instanceof Error ? error.message : "无法刷新机会数据", "err");
    }
  }, []);

  React.useEffect(() => { void refreshMetrics(true); }, [refreshMetrics]);

  React.useEffect(() => {
    if (!activeMetricsJob) return;
    let active = true;
    let progress = -1;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const job = await api.get<Job>(`/api/jobs/${activeMetricsJob}`);
        if (!active) return;
        setMetricsJob(job);
        if (job.state !== "running") {
          await reload(true);
          if (active) setMetricsJobId(null);
          return;
        }
        if (job.progress !== progress) {
          progress = job.progress;
          void reload(true);
        }
      } catch {
        if (!active) return;
      }
      timer = setTimeout(poll, 1000);
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [activeMetricsJob, reload]);

  React.useEffect(() => {
    if (!syncJob || syncJob.state !== "running") return;
    const timer = window.setInterval(async () => {
      try {
        const job = await api.get<Job>(`/api/jobs/${syncJob.id}`);
        setSyncJob(job);
        if (job.state === "done" || job.state === "failed") {
          window.clearInterval(timer);
          qs.reload(true);
          toast(job.message, job.state === "done" ? "ok" : "err");
        }
      } catch {
        // 单次进度查询失败时，下一次轮询继续尝试。
      }
    }, 700);
    return () => window.clearInterval(timer);
  }, [syncJob?.id, syncJob?.state]);

  const list = React.useMemo(() => {
    let l = [...all];
    if (tab === "todo") {
      l = l.filter((x) => ["inbox", "researching", "pending_review"].includes(x.status));
    } else if (tab === "selected") {
      l = l.filter((x) => x.status === "inbox" && x.bucket === "selected" && x.source !== "imported");
    } else {
      l = l.filter((x) => x.status === tab);
    }
    if (domain !== "all") l = l.filter((x) => x.domain === domain);
    if (kw.trim()) {
      const k = kw.trim().toLowerCase();
      l = l.filter((x) => (x.title + x.excerpt + x.tags.join(" ")).toLowerCase().includes(k));
    }
    const order: Record<string, number> = { pending_review: 0, researching: 1, inbox: 2 };
    return l.sort(
      (a, b) => Number(b.source === "imported") - Number(a.source === "imported") ||
        (a.source === "imported" && b.source === "imported" ? b.syncedAt.localeCompare(a.syncedAt) : 0) ||
        (order[a.status] ?? 3) - (order[b.status] ?? 3) ||
        (sort === "opportunity" ? (questionOpportunity(b.metrics) ?? -1) - (questionOpportunity(a.metrics) ?? -1) : 0) ||
        b.fit - a.fit
    );
  }, [all, tab, domain, kw, sort]);

  async function findQuestions() {
    setStarting(true);
    try {
      const result = await api.post<{ jobId: string }>("/api/questions/discover");
      setSyncJob({ id: result.jobId, kind: "discover_questions", questionId: null, stage: "准备", progress: 0.02,
        message: "正在准备按领域找题", state: "running", startedAt: new Date().toISOString(), finishedAt: null });
      setTab("todo");
      setDomain("all");
      setKw("");
    } catch (e) {
      toast(e instanceof Error ? e.message : "找题未能启动", "err");
    } finally {
      setStarting(false);
    }
  }

  async function doDismiss() {
    if (!confirmDismiss) return;
    try {
      const r = await api.post<{ freedBytes?: number }>(
        `/api/questions/${confirmDismiss.id}/dismiss`
      );
      clearDraftRecovery(confirmDismiss.id);
      toast(`已弃用，释放 ${Math.round((r.freedBytes ?? 0) / 1024)} KB 本地空间`, "ok");
      setConfirmDismiss(null);
      qs.reload(true);
    } catch (e) {
      toast(e instanceof Error ? e.message : "操作失败", "err");
    }
  }

  async function restore(item: Question) {
    if (restoring) return;
    setRestoring(true);
    try {
      await api.post(`/api/questions/${item.id}/restore`);
      clearDraftRecovery(item.id);
      await qs.reload(true);
      void refreshMetrics(true);
      toast(t("已恢复到待回答", "已恢复到待阅"), "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : "恢复失败", "err");
    } finally {
      setRestoring(false);
    }
  }

  async function syncNow(recent = false) {
    if (syncJob?.state === "running") return;
    try {
      const result = await api.post<{ jobId: string }>(recent ? "/api/questions/sync/recent" : "/api/questions/sync");
      setSyncJob({ id: result.jobId, kind: "sync", questionId: null, stage: "准备", progress: 0.02, message: recent ? "正在准备最近 3 天通知" : "正在连接知乎", state: "running", startedAt: new Date().toISOString(), finishedAt: null });
      toast(recent ? "开始同步最近 3 天的邀请与推荐" : "开始同步知乎通知", "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : "同步失败", "err");
    }
  }

  React.useEffect(() => setPage(0), [kw, tab, domain, sort]);
  const pages = Math.max(1, Math.ceil(list.length / 5));
  const currentPage = Math.min(page, pages - 1);
  const todo = all.filter(q => ["inbox", "researching", "pending_review"].includes(q.status)).length;
  const tabs = [["todo", t("全部待办", "全部奏事")], ["inbox", t("待回答", "待阅")], ["researching", t("生成中", "拟奏中")], ["pending_review", t("待定稿", "待批")]];
  const syncing = starting || syncJob?.state === "running";

  return (
    <main className="page">
      <header className="page-head">
        <div>
          <h1 className="page-title">{t("问题收件箱", "奏章房")}</h1>
          <p className="page-sub">{t(`${todo} 道待办`, `通政司收呈，现有 ${todo} 件奏事待办。`)}</p>
        </div>
        <div className="page-actions">
          <ImportQuestions onImported={() => { setTab("todo"); setDomain("all"); setKw(""); setPage(0); void qs.reload(true); }} />
          <button className="btn btn-primary" onClick={findQuestions} disabled={syncing}><IconSearch size={14} /> {t("主动找题", "访求新题")}</button>
          <button className="btn" onClick={() => setMore(true)}>更多 ▾</button>
        </div>
      </header>

      {syncJob && (
        <div className="sync-progress" role="status" aria-live="polite">
          <div className="sync-progress-head"><span>{syncJob.state === "failed" ? "未完成" : syncJob.state === "done" ? "已完成" : syncJob.stage}</span><span>{Math.round(syncJob.progress * 100)}%</span></div>
          <div className="sync-progress-track"><i style={{ width: `${Math.max(2, Math.round(syncJob.progress * 100))}%` }} /></div>
          <div className="sync-progress-message">{syncJob.message}</div>
        </div>
      )}

      <div className="page-body">
      {refreshingMetrics || metricsJob ? (
        <p className="answer-sync-status" role={metricsJob?.state === "failed" && !refreshingMetrics ? "alert" : "status"}>
          {refreshingMetrics && metricsJob?.id !== activeMetricsJob ? "正在查询待答题的原题数据…" : metricsJob?.message}
        </p>
      ) : null}

      <div className="view-tabs">
        {tabs.map(([key, label]) => <button key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>{label} <small>{key === "todo" ? todo : all.filter(q => q.status === key).length}</small></button>)}
        <select aria-label="归档筛选" value={["answered","dismissed"].includes(tab) ? tab : ""} onChange={e => setTab(e.target.value || "todo")}>
          <option value="">{t("归档", "入档")}</option><option value="answered">已回答</option><option value="dismissed">已弃用</option>
        </select>
        {tab === "selected" && <button aria-pressed="true" onClick={() => setTab("todo")}>重点队列 ×</button>}
      </div>
      <div className="list-tools">
        <input className="input" aria-label="搜索标题、标签" placeholder={t("搜标题、标签", "搜奏题、标签")} value={kw} onChange={e => setKw(e.target.value)} />
        <div className="inline-tools"><select className="select" aria-label="筛选领域" value={domain} onChange={e => setDomain(e.target.value)}>
          <option value="all">全部领域</option>{domains.map(d => <option key={d.domain} value={d.domain}>{d.domain || "未分类"}</option>)}
        </select><select className="select" aria-label="排序依据" value={sort} onChange={e => setSort(e.target.value)}><option value="fit">按契合度</option><option value="opportunity">按答题分</option></select></div>
      </div>
      {qs.error && <p role="alert">{qs.error} <button className="btn" onClick={() => void reload()}>重试</button></p>}
      {list.length ? <div className="surface question-list">
        <div className="question-row question-columns"><span>{t("问题","奏题")}</span><span>{sort === "fit" ? "契合度" : "答题分"}</span><span>{t("状态","办理进度")}</span><span /></div>
        {list.slice(currentPage * 5, currentPage * 5 + 5).map(item => <MemorialRow key={item.id} q={item} sort={sort} onDismiss={setConfirmDismiss} onRestore={restore} restoreDisabled={restoring} />)}
      </div> : <Empty glyph="问">{qs.loading ? "正在读取问题…" : "没有符合条件的问题。可以调整筛选、找题或导入问题。"}</Empty>}
      <div className="list-tools"><small className="dim">{t("手动导入置顶", "亲自收录的奏章置顶")} · 共 {list.length} 条</small>
        {pages > 1 && <div className="inline-tools"><button className="btn btn-sm" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>上一页</button><span>{currentPage + 1} / {pages}</span><button className="btn btn-sm" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>下一页</button></div>}
      </div>
      <details className="creator-help"><summary>评分说明</summary><p>契合度衡量问题与领域画像的匹配程度。答题分综合浏览、关注、回答数和问题新鲜度。缺口值为每条回答对应的浏览量。</p></details>
      {more && <Modal title="收件箱操作" onClose={() => setMore(false)}><div className="action-list">
        {canSync && <><button className="btn" disabled={syncing} onClick={() => { setMore(false); void syncNow(); }}>立即同步</button>
        <button className="btn" disabled={syncing} onClick={() => { setMore(false); void syncNow(true); }}>同步近 3 天</button></>}
        <button className="btn" disabled={refreshingMetrics} onClick={() => { setMore(false); void refreshMetrics(false); }}>刷新机会数据</button>
        <button className="btn" onClick={() => { setMore(false); setTab("selected"); }}>查看重点队列</button></div></Modal>}
      {confirmDismiss && (
        <Modal
          title={t("弃用这个问题？", "撤下这份奏章？")}
          sub={`「${confirmDismiss.title}」`}
          onClose={() => setConfirmDismiss(null)}
        >
          <p style={{ fontSize: 12.5, color: "var(--ink-2)", lineHeight: 1.8 }}>
            会删除本地已生成的正稿与配图，释放磁盘空间，并把这个问题标记为「弃用」。
            之后可从「已弃用」恢复问题，但已删除的稿件与配图不会恢复。
          </p>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 20 }}>
            <button className="btn" onClick={() => setConfirmDismiss(null)}>
              再想想
            </button>
            <button className="btn btn-red" onClick={doDismiss}>
              确认弃用
            </button>
          </div>
        </Modal>
      )}
    </div>
    </main>
  );
}

export default function InboxPage() {
  return <React.Suspense fallback={null}><Inbox /></React.Suspense>;
}

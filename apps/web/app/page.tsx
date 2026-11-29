"use client";

import { useThemeCopy } from "@/lib/theme";

import React from "react";
import Link from "next/link";
import ImportQuestions from "@/components/ImportQuestions";
import {
  IconArrowRight,
  IconRefresh,
  IconQuill,
  SectionTitle,
  relTime,
} from "@/components/ui";
import { api, toast } from "@/lib/api";
import { useLoad } from "@/lib/hooks";
import type {
  DomainCount,
  Draft,
  EventItem,
  Question,
  Session,
  Settings,
  Job,
} from "@/lib/types";

function slotStates(times: string[], lastSyncAt: string | null) {
  const now = new Date();
  const sync = lastSyncAt ? new Date(lastSyncAt) : null;
  const rows = times.map((t) => {
    const [h, m] = t.split(":").map(Number);
    const slot = new Date(now);
    slot.setHours(h || 0, m || 0, 0, 0);
    const done = !!sync && sync.getTime() >= slot.getTime();
    return { time: t, done, past: now.getTime() > slot.getTime() };
  });
  const nextIdx = rows.findIndex((r) => !r.done && !r.past);
  return rows.map((r, i) => ({
    ...r,
    state: r.done ? "done" : i === nextIdx ? "live" : "",
  }));
}

export default function DeskHome() {
  const t = useThemeCopy();
  const q = useLoad<{ questions: Question[]; domains: DomainCount[] }>(() =>
    api.get("/api/questions")
  );
  const ev = useLoad<{ events: EventItem[] }>(() => api.get("/api/events"));
  const se = useLoad<Settings>(() => api.get("/api/settings"));
  const ss = useLoad<Session>(() => api.get("/api/session"));
  const [syncJob, setSyncJob] = React.useState<Job | null>(null);

  const all = q.data?.questions ?? [];
  const pending = all.filter((x) => x.status === "pending_review");
  const researching = all.filter((x) => x.status === "researching");
  const queue = all.filter((x) => x.status === "inbox" && x.bucket === "selected" && x.source !== "imported");
  const available = all.filter((x) => x.status === "inbox");
  const imported = available.filter((x) => x.source === "imported");
  const first = pending[0];

  const featured = useLoad<Draft | null>(() => first ? api.get(`/api/drafts/${encodeURIComponent(first.id)}`) : Promise.resolve(null), [first?.id]);
  const unchecked = first && featured.data?.questionId === first.id ? featured.data.doubts.filter(d => d.status === "open" || d.status === "unverified").length : null;

  const slots = slotStates(se.data?.cronTimes ?? ["07:00", "15:00", "20:00"], ss.data?.lastSyncAt ?? null);

  React.useEffect(() => {
    if (!syncJob || syncJob.state !== "running") return;
    const timer = window.setInterval(async () => {
      try {
        const job = await api.get<Job>(`/api/jobs/${syncJob.id}`);
        setSyncJob(job);
        if (job.state === "done" || job.state === "failed") {
          window.clearInterval(timer);
          q.reload(true);
          ev.reload(true);
          toast(job.state === "done" ? job.message || "同步完成" : `同步失败：${job.message}`, job.state === "done" ? "ok" : "err");
        }
      } catch {
        // 单次进度查询失败时，下一次轮询继续尝试。
      }
    }, 700);
    return () => window.clearInterval(timer);
  }, [syncJob?.id, syncJob?.state]);

  async function syncNow() {
    if (syncJob?.state === "running") return;
    try {
      const result = await api.post<{ jobId: string }>("/api/questions/sync");
      setSyncJob({ id: result.jobId, kind: "sync", questionId: null, stage: "准备", progress: 0.02, message: "正在连接知乎", state: "running", startedAt: new Date().toISOString(), finishedAt: null });
      toast("已开始同步，稍等片刻看结果", "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : "同步失败", "err");
    }
  }

  const scheduled = ss.data?.canSyncNotifications && se.data?.autoSync;
  const nextSlot = slots.find((slot) => slot.state === "live")?.time ?? slots[0]?.time;

  return (
    <main className="page">
      <header className="page-head">
        <div><h1 className="page-title">{t("概览", "御案总览")}</h1>
          <p className="page-sub">{q.loading ? "正在读取草稿…" : first
            ? t(`有 ${pending.length} 篇回答草稿等你定稿。`, `翰林院呈稿 ${pending.length} 篇，候御前批阅。`)
            : t("目前没有待定稿的回答。", "暂无候批奏稿。")}</p>
        </div>
        <ImportQuestions onImported={() => void q.reload(true)} />
      </header>
      {syncJob && (
        <div className="sync-progress" role="status" aria-live="polite">
          <div className="sync-progress-head"><span>{syncJob.state === "failed" ? "同步失败" : syncJob.state === "done" ? "同步完成" : syncJob.stage}</span><span>{Math.round(syncJob.progress * 100)}%</span></div>
          <div className="sync-progress-track"><i style={{ width: `${Math.max(2, Math.round(syncJob.progress * 100))}%` }} /></div>
          <div className="sync-progress-message">{syncJob.message}</div>
        </div>
      )}


      <div className="page-body flows">
        {q.error && <p role="alert">{q.error} <button className="btn" onClick={() => void q.reload()}>重试</button></p>}
        <section className="featured-draft">
          <div className="feature-copy">
            <div className="feature-label"><IconQuill size={16} /> {first ? t("下一篇回答草稿", "翰林院呈稿") : t("待选问题", "新呈奏章")}</div>
            <h2>{first ? first.title : t("从收件箱选一道想回答的问题", "进奏章房，选一件拟答的奏章")}</h2>
            {first && <p className="dim">{[first.domain, `${first.wordCount.toLocaleString()} 字`, unchecked === null ? null : `${unchecked} 处待核实`].filter(Boolean).join(" · ")}</p>}
            <Link className="btn btn-primary" href={first ? `/desk?id=${encodeURIComponent(first.id)}` : "/inbox"}>{first ? t("查看草稿", "开卷批阅") : t("打开收件箱", "进奏章房")} <IconArrowRight size={15} /></Link>
          </div>
          <img className="paper-folio" src="/folio.svg" alt="" width={122} height={84} />
        </section>
        {pending.length > 1 && <section>
          <SectionTitle right={<Link href="/inbox?view=pending_review">{t("全部草稿", "全部奏稿")} →</Link>}>{t("其他回答草稿", "其余待批奏稿")}</SectionTitle>
          <div className="surface">{pending.slice(1, 4).map(item =>
            <Link key={item.id} className="reading-row" href={`/desk?id=${encodeURIComponent(item.id)}`}>
              <IconQuill size={18} /><div className="row-copy"><strong>{item.title}</strong><small>{[item.domain, `${item.wordCount} 字`].filter(Boolean).join(" · ")}</small></div><span>›</span>
            </Link>)}</div>
        </section>}
        <section>
          <SectionTitle right={<Link href="/inbox">{t("打开收件箱", "进奏章房")} →</Link>}>{t("待选问题", "新呈奏章")}</SectionTitle>
          <div className="surface reading-row"><div className="row-copy"><strong>{available.length} {t("道待回答", "件待阅")}</strong>
            <small>{imported.length} {t("道手动导入", "件亲自收录")}{researching.length > 0 && ` · ${researching.length} 篇正在生成草稿`}</small></div>
            <Link className="text-action" href="/inbox?view=selected">{t("查看重点队列", "查看优先奏章")} ({queue.length}) ›</Link></div>
        </section>
        <details className="disclosure"><summary>{t("同步与近期动态", "值守与呈报记录")} <span>{scheduled && nextSlot ? `下次同步 ${nextSlot}` : "定时同步已关闭"}</span></summary>
          {ss.data?.canSyncNotifications && <div className="inline-tools"><span>{scheduled ? se.data?.cronTimes.join(" · ") : "手动同步"}</span><button className="btn" disabled={syncJob?.state === "running"} onClick={syncNow}><IconRefresh size={14} /> 同步通知</button></div>}
          {(ev.data?.events ?? []).slice(0, 7).map(event => {
            const draftReady = event.kind === "job" && [
              "初稿和素材已保存，等待人工批阅",
              "回答草稿和素材已保存，可以打开草稿检查。",
            ].includes(event.detail);
            const detail = draftReady ? t("回答草稿和素材已保存，可以打开草稿检查。", "奏稿与考据已备，候御前批阅。") : event.detail;
            return <div className="activity-line" key={event.id}>
              <strong>{event.title}</strong><small>{detail} · {relTime(event.createdAt)}</small>
            </div>;
          })}
          {ev.data && !ev.data.events.length && <p className="dim">暂无动态。</p>}
        </details>
      </div>
    </main>
  );
}

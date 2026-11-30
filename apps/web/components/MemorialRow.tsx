"use client";

import Link from "next/link";
import React from "react";
import { useThemeCopy } from "@/lib/theme";
import type { Question } from "@/lib/types";
import { openExternal } from "@/lib/api";
import { formatMetric, opportunityLevel, questionOpportunity } from "@/lib/creator-metrics";
import { relTime, Modal, StatusStamp } from "./ui";

export default function MemorialRow({ q, sort, onDismiss, onRestore, restoreDisabled }: {
  q: Question;
  sort: string;
  onDismiss: (q: Question) => void;
  onRestore: (q: Question) => void;
  restoreDisabled: boolean;
}) {
  const t = useThemeCopy();
  const [details, setDetails] = React.useState(false);
  const source = { imported: t("手动导入", "亲自收录"), discovered: t("主动找题", "访求新题"), invite: "邀请回答", recommend: "推荐回答" }[q.source];
  const metrics = q.metrics;
  const opportunity = questionOpportunity(metrics);
  const fit = q.fitEvaluated ? Math.round(q.fit * 100) : null;
  const archived = q.status === "answered" || q.status === "dismissed";
  const action = q.status === "pending_review" ? t("看草稿", "批阅") : q.status === "researching" ? "查看进度" : t("写思路", "拟批意");
  const desk = `/desk?id=${encodeURIComponent(q.id)}`;
  return (
    <article className="question-row">
      <div className="row-copy">
        <button className="question-title" onClick={() => setDetails(true)}>{q.title}</button>
        <small><span className={q.source === "imported" ? "accent-text" : undefined}>{source}</span>{q.domain && ` · ${q.domain}`}</small>
      </div>
      <span className="list-score">{formatMetric(sort === "opportunity" ? opportunity : fit)}</span>
      <StatusStamp status={q.status} />
      {archived ? q.status === "dismissed" ? <button className="text-action" disabled={restoreDisabled} onClick={() => onRestore(q)}>恢复</button> :
        <button className="text-action" onClick={() => void openExternal(q.url)}>看原文 ↗</button> :
        <Link className="text-action" href={desk}>{action} ›</Link>}
      {details && <Modal title={q.title} sub={[source, q.domain, q.subDomain, q.askerName, relTime(q.syncedAt)].filter(Boolean).join(" · ")} onClose={() => setDetails(false)}>
        {q.excerpt && <p>{q.excerpt}</p>}
        <dl className="detail-metrics">
          <dt>契合度</dt><dd>{fit ?? "待评分"}</dd>
          <dt>答题分</dt><dd>{opportunity === null ? q.metricsError || "待补齐" : `${formatMetric(opportunity)} · ${opportunityLevel(opportunity).label}`}</dd>
          <dt>回答 / 关注</dt><dd>{formatMetric(metrics?.answers ?? (q.answerCount || null))} / {formatMetric(metrics?.followers ?? (q.followerCount || null))}</dd>
          <dt>浏览 / 缺口值</dt><dd>{formatMetric(metrics?.views ?? null)} / {metrics?.answers === 0 ? "无回答" : formatMetric(metrics?.views != null && metrics.answers ? metrics.views / metrics.answers : null)}</dd>
          {q.hasDraft && <><dt>草稿</dt><dd>{q.wordCount} 字 · {q.imageCount} 张配图</dd></>}
        </dl>
        {!!q.tags.length && <p className="dim">{q.tags.map(tag => "#"+tag).join("  ")}</p>}
        <div className="inline-tools"><button className="btn" onClick={() => void openExternal(q.url)}>在知乎打开 ↗</button>
          {q.status === "inbox" && <button className="btn" onClick={() => { setDetails(false); onDismiss(q); }}>{t("弃用问题", "撤下此奏")}</button>}
          {!archived && <Link className="btn btn-primary" href={desk}>{action}</Link>}</div>
      </Modal>}
    </article>
  );
}

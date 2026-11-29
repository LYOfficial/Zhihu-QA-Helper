"use client";

import { useThemeCopy } from "@/lib/theme";

import React from "react";
import { Empty, Spinner, SectionTitle } from "@/components/ui";
import { api } from "@/lib/api";
import { useLoad, usePoll } from "@/lib/hooks";
import type { DomainCount, Question, StatsOverview, StatsPoint } from "@/lib/types";

function ActivityChart({ points, collected, answered }: { points: StatsPoint[]; collected: string; answered: string }) {
  const max = Math.max(1, ...points.flatMap(point => [point.collected, point.answered]));
  return <div className="activity-chart" role="list" aria-label="每日收录与作答">
    {points.map((p,i) => <div className="chart-day" key={p.date} role="listitem" tabIndex={0}
      aria-label={`${p.date}，${collected} ${p.collected}，${answered} ${p.answered}`}>
      <div className="chart-bars"><i style={{height:`${p.collected / max * 100}%`}} /><i style={{height:`${p.answered / max * 100}%`}} /></div>
      <small>{i === 0 || i === points.length-1 || i % 3 === 0 ? p.date.slice(5) : " "}</small>
      <span className="chart-tooltip">{p.date}<br />{collected} {p.collected} · {answered} {p.answered}</span>
    </div>)}
  </div>;
}

export default function StatsPage() {
  const t = useThemeCopy();
  const st = useLoad<StatsOverview>(() => api.get("/api/stats/overview"));
  usePoll(() => void st.reload(true), 5000, true);
  const se = useLoad<{ series: StatsPoint[] }>(() => api.get("/api/stats/series?days=14"));
  const qs = useLoad<{ questions: Question[]; domains: DomainCount[] }>(() =>
    api.get("/api/questions?status=all")
  );

  const s = st.data;
  const points = se.data?.series ?? [];
  const domains = qs.data?.domains ?? [];
  const maxDomain = Math.max(1, ...domains.map((d) => d.count));

  return (
    <main className="page">
      <header className="page-head">
        <div>
          <h1 className="page-title">
            {t("活动统计","奏事簿")}
          </h1>
          <p className="page-sub">{t("回看问题收录和实际完成的回答。","按日记下收呈的奏章与已作的批答。")}</p>
        </div>
      </header>

      <div className="page-body flows">

      {!s ? (
        <div style={{ padding: 30, color: "var(--ink-3)" }}>
          <Spinner /> 正在统计…
        </div>
      ) : (
        <>
          <section className="surface trend-panel">
            <SectionTitle right={points.length ? `${points[0].date.slice(5)} — ${points[points.length-1].date.slice(5)}` : ""}>{t("近 14 天的收录与作答","近十四日收呈与批答")}</SectionTitle>
            {se.error ? <p role="alert">{se.error} <button className="btn btn-sm" onClick={() => void se.reload()}>重试</button></p> : !points.length ? <p className="dim">{se.loading ? "正在读取每日数据…" : "暂无记录。"}</p> : <>
              <div className="trend-counts"><div><small>{t("收录问题","收呈奏章")}</small><strong>{points.reduce((total, point) => total + point.collected, 0)}</strong></div>
                <div><small>{t("完成回答","完成批答")}</small><strong>{points.reduce((total, point) => total + point.answered, 0)}</strong></div></div>
              <div className="chart-key"><span>{t("收录问题","收呈奏章")}</span><span>{t("完成回答","完成批答")}</span></div>
              <ActivityChart points={points} collected={t("收录问题","收呈奏章")} answered={t("完成回答","完成批答")} /></>}
          </section>
          <section><SectionTitle>{t("其他指标","总簿")}</SectionTitle><div className="surface metric-grid">
            <div><small>{t("累计收录","累计收呈")}</small><strong>{s.totalQuestions}</strong></div>
            <div title={`归档率 ${(s.hitRate * 100).toFixed(0)}%`}><small>{t("累计已回答","累计批答")}</small><strong>{s.answered}</strong></div>
            <div><small>{t("待定稿","候批奏稿")}</small><strong>{s.pendingReview}</strong></div>
            <div title={s.voteupsThrough ? "统计截至 "+s.voteupsThrough : undefined}><small>{s.voteups30d != null ? "近 30 天获赞" : "已同步作答获赞"}</small><strong>{(s.voteups30d ?? s.syncedAnswerVoteups)?.toLocaleString("zh-CN") ?? "—"}</strong></div>
          </div></section>
          <details className="disclosure"><summary>领域分布 <span>{domains.length} 个领域</span></summary>
              {domains.length === 0 ? (
                <Empty glyph="账">还没有数据。</Empty>
              ) : (
                domains.map((d) => (
                  <div
                    key={d.domain}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "96px 1fr 40px",
                      gap: 12,
                      alignItems: "center",
                      padding: "9px 0",
                      borderBottom: "1px solid var(--rule)",
                    }}
                  >
                    <span style={{ fontFamily: "var(--font-kai)", fontSize: 14 }}>
                      {d.domain || "未分类"}
                    </span>
                    <div className="bar blue">
                      <i style={{ width: `${(d.count / maxDomain) * 100}%` }} />
                    </div>
                    <span className="mono right" style={{ fontSize: 12, color: "var(--ink-3)" }}>
                      {d.count}
                    </span>
                  </div>
                ))
              )}
          </details>
          <details className="disclosure"><summary>{t("产出效率与本地占用","拟稿用时与本地占用")}</summary>
              <div className="kv"><span>本地配图</span><b>{s.images} 张 · {(s.imagesBytes / (1024 * 1024)).toFixed(1)} MB</b></div>
              <div className="kv">
                <span>已生成初稿</span>
                <b>{s.drafts}</b>
              </div>
              <div className="kv">
                <span>平均契合度</span>
                <b>{(s.avgFit * 100).toFixed(0)}</b>
              </div>
              <div className="kv">
                <span>估算节省</span>
                <b>{(s.savedMinutes / 60).toFixed(1)} 小时</b>
              </div>
              <div className="kv">
                <span>单稿平均</span>
                <b>{s.drafts ? Math.round(s.savedMinutes / s.drafts) : 0} 分钟</b>
              </div>

              <div className="divider" />
              <SectionTitle>说明</SectionTitle>
              <p style={{ fontSize: 11.5, color: "var(--ink-3)", lineHeight: 1.8 }}>
                「节省时间」按每篇初稿人工查阅资料约 25 分钟估算，不含你自己落笔的时间——
                那部分本来就不该被替代。
              </p>
          </details>
        </>
      )}
    </div>
    </main>
  );
}

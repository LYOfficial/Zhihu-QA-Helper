"use client";

import { useThemeCopy } from "@/lib/theme";

import React from "react";
import ProfileAnalysis, { type AnalysisRequest } from "@/components/ProfileAnalysis";
import {
  Empty,
  IconSpark,
  Modal,
  IconX,
  SectionTitle,
  Spinner,
  relTime,
} from "@/components/ui";
import { api, toast } from "@/lib/api";
import { useLoad } from "@/lib/hooks";
import type { Job, Profile, ProfileStyle, ProfileTerm } from "@/lib/types";

const GROUPS: { key: ProfileTerm["kind"]; label: string; hint: string }[] = [
  { key: "primary", label: "主领域", hint: "账号的立身之本，最多两个" },
  { key: "sub", label: "子领域", hint: "主领域下更细的分支，决定内容深度" },
  { key: "adjacent", label: "附属领域", hint: "答过且表现不差，可以迁移过去的方向" },
];

const STYLE_ROWS: {
  key: "voice" | "structure" | "sentence" | "pacing" | "formatting" | "examples" | "length";
  label: string;
}[] = [
  { key: "voice", label: "语气与人称" },
  { key: "structure", label: "结构差异" },
  { key: "sentence", label: "句子节奏" },
  { key: "pacing", label: "详略取舍" },
  { key: "formatting", label: "排版习惯" },
  { key: "examples", label: "论据偏好" },
  { key: "length", label: "常见篇幅" },
];

export default function ProfilePage() {
  const p = useLoad<Profile>(() => api.get("/api/profile"));
  const [terms, setTerms] = React.useState<ProfileTerm[]>([]);
  const [summary, setSummary] = React.useState("");
  const [style, setStyle] = React.useState<ProfileStyle | null>(null);
  const [dirty, setDirty] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [analyzing, setAnalyzing] = React.useState(false);
  const [job, setJob] = React.useState<Job | null>(null);
  const jobIdRef = React.useRef<string | null>(null);
  const t = useThemeCopy();
  const [tab, setTab] = React.useState("domains");
  const [editSummary, setEditSummary] = React.useState(false);
  const [termEditor, setTermEditor] = React.useState<ProfileTerm | null>(null);
  const [keywords, setKeywords] = React.useState("");
  function editTerm(term: ProfileTerm) {
    setTermEditor({ ...term });
    setKeywords(term.keywords.join("、"));
  }

  React.useEffect(() => {
    if (p.data) {
      setTerms(p.data.terms);
      setSummary(p.data.summary);
      setStyle(p.data.style ?? null);
      setDirty(false);
      setAnalyzing(p.data.status === "running");
    }
  }, [p.data]);

  React.useEffect(() => {
    const running = analyzing || p.data?.status === "running";
    if (!running) return;
    let alive = true;
    const poll = async () => {
      try {
        const r = await api.get<{ jobs: Job[] }>("/api/jobs");
        const current = r.jobs.find(
          (x) => x.kind === "profile" && (!jobIdRef.current || x.id === jobIdRef.current)
        );
        if (!alive) return;
        if (current) setJob(current);
        if (!current) return;
        if (current.state === "done" || current.state === "failed") {
          setAnalyzing(false);
          setBusy(false);
          jobIdRef.current = null;
          if (current.state === "done") {
            toast("领域画像已更新", "ok");
            p.reload(true);
          } else {
            p.reload(true);
            toast(`画像分析失败：${current.message}`, "err");
          }
        }
      } catch {
        // 单次轮询失败不打断后台任务
      }
    };
    poll();
    const timer = window.setInterval(poll, 900);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [analyzing, p.data?.status, p.reload]);

  function applyTerm() {
    if (!termEditor?.label.trim()) return;
    const next = { ...termEditor, label: termEditor.label.trim(), keywords: keywords.split(/[、,，\s]+/).filter(Boolean) };
    setTerms(items => items.some(item => item.id === next.id) ? items.map(item => item.id === next.id ? next : item) : [...items, next]);
    setDirty(true);
    setTermEditor(null);
  }

  async function save() {
    setBusy(true);
    try {
      await api.put("/api/profile", { summary, terms, style });
      toast("画像已保存", "ok");
      setDirty(false);
      p.reload(true);
    } catch (e) {
      toast(e instanceof Error ? e.message : "保存失败", "err");
    } finally {
      setBusy(false);
    }
  }

  async function analyze(request: AnalysisRequest) {
    try {
      setBusy(true);
      setAnalyzing(true);
      setJob(null);
      const started = await api.post<{ jobId?: string }>("/api/profile/analyze", request);
      jobIdRef.current = started.jobId ?? null;
      toast("已开始分析，进度会实时显示", "ok");
    } catch (e) {
      setBusy(false);
      setAnalyzing(false);
      toast(e instanceof Error ? e.message : "启动失败", "err");
    }
  }

  const status = p.data?.status ?? "empty";

  return (
    <main className="page" style={{ paddingBottom: dirty ? 96 : 72 }}>
      <header className="page-head">
        <div>
          <h1 className="page-title">
            {t("领域画像", "专长册")}
          </h1>
          <p className="page-sub">
            {status === "ready"
              ? `基于历史创作归纳 · ${relTime(
                  p.data?.updatedAt
                )}更新`
              : "还没有画像。登录后让大模型读一遍你的历史回答，它会替你划出能力边界。"}
          </p>
        </div>
        <div className="page-actions">
          <ProfileAnalysis label={t("重新分析", "重编此册")} disabled={busy || dirty || analyzing || status === "running"} onStart={analyze} />
        </div>
      </header>

      <div className="page-body">

      {(analyzing || status === "running") && (
        <div className="profile-progress">
          <div className="profile-progress-copy">
            <div className="eyebrow">LIVE PROFILE MAP</div>
            <h2>{job?.stage || "正在准备画像分析"}</h2>
            <p>{job?.message || "连接知乎，读取你的回答与文章"}</p>
            <div className="profile-progress-track">
              <i style={{ width: `${Math.max(4, (job?.progress ?? 0.04) * 100)}%` }} />
            </div>
            <span className="profile-progress-percent">
              {Math.round((job?.progress ?? 0.04) * 100)}%
            </span>
          </div>
          <div className="profile-orbit" aria-hidden="true">
            <i className="orbit-core" />
            {Array.from({ length: 7 }).map((_, i) => (
              <i key={i} className="orbit-node" style={{ "--i": i } as React.CSSProperties} />
            ))}
          </div>
        </div>
      )}

      {status === "empty" || status === "running" ? (
        <Empty glyph="画">
          {status === "running"
            ? "画像分析正在后台进行。你可以切换页面，回来后会继续显示实时进度。"
            : "还没有画像。可以先分析最近的回答与文章，归纳你擅长的领域。"}
        </Empty>
      ) : (
        <div className="flows">
          <div className="view-tabs">{[["domains",t("擅长领域","所长")],["style",t("写作风格","行文习惯")],["evidence",t("作品依据","旧作出处")]].map(([key,name]) =>
            <button key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>{name}</button>)}</div>
          {tab === "domains" && <>
            <div className="summary-panel"><SectionTitle right={<button className="text-action" onClick={() => setEditSummary(!editSummary)}>{editSummary ? "收起" : t("编辑结论","修订提要")}</button>}>{t("归纳结论","所长提要")}</SectionTitle>
              {editSummary ? <textarea className="textarea" aria-label="归纳结论" value={summary} onChange={e => { setSummary(e.target.value); setDirty(true); }} /> : <p>{summary || "暂无归纳结论"}</p>}
            </div>
            {GROUPS.map(g => {
              const rows = terms.filter(term => term.kind === g.key);
              const labels = { primary: "主修领域", sub: "细分领域", adjacent: "旁及领域" };
              const label = t(g.label, labels[g.key]);
              const contents = <><div className="inline-tools group-actions"><span className="dim">{g.hint}</span><button className="text-action" onClick={() => editTerm({ id: crypto.randomUUID(), kind: g.key, label: "", keywords: [], weight: 0.5, note: "", locked: false })}>{t("添加词条","增录词条")} ＋</button></div>
                <div className="surface">{rows.map(term => <div className="reading-row" key={term.id}>
                  <div className="row-copy"><strong>{term.label}</strong><small>{term.keywords.join("、") || term.note}</small></div>
                  <span>权重 {term.weight.toFixed(2)}</span><button className="text-action" onClick={() => editTerm(term)}>编辑 ›</button></div>)}</div></>;
              return g.key === "primary" ? <section key={g.key}><SectionTitle>{label}</SectionTitle>{contents}</section> :
                <details className="disclosure" key={g.key}><summary>{label}<span>{rows.length} 个词条</span></summary>{contents}</details>;
            })}
            <details className="creator-help"><summary>契合度与关键词说明</summary><p>问题标题和标签与词条关键词匹配，权重决定对契合度的影响。主领域可从 0.9 起，子领域 0.6–0.85，附属领域 0.3–0.6。可补充领域内常用别名或同义词。</p></details>
          </>}
          {tab === "evidence" && <section className="surface panel-pad"><SectionTitle>{t("作品依据","旧作出处")}</SectionTitle>
            {p.data?.evidence.length ? <ol className="evidence-list">{p.data.evidence.map((e,i) => <li key={i}>{e}</li>)}</ol> : <p>暂无作品依据。</p>}</section>}
          {tab === "style" && !style && <p className="dim">暂无写作风格记录，可通过重新分析补充。</p>}
            {tab === "style" && style && (
              <div style={{ margin: "6px 0 30px" }}>
                <SectionTitle right={<span className="dim">按题材参考，不套固定写法</span>}>
                  {t("写作风格", "行文习惯")}
                </SectionTitle>
                <div
                  style={{
                    border: "1px solid var(--rule)",
                    background: "var(--paper-raised)",
                    padding: "10px 14px",
                  }}
                >
                  {STYLE_ROWS.map(({ key, label }) => {
                    const text = String(style[key] ?? "").trim();
                    if (!text) return null;
                    return (
                      <div
                        key={key}
                        style={{
                          display: "flex",
                          gap: 14,
                          padding: "6px 0",
                          borderBottom: "1px dotted var(--rule-2)",
                        }}
                      >
                        <span
                          style={{
                            width: 72,
                            flexShrink: 0,
                            fontSize: 11.5,
                            color: "var(--ink-3)",
                          }}
                        >
                          {label}
                        </span>
                        <span style={{ fontSize: 12.5, lineHeight: 1.75, color: "var(--ink-2)" }}>
                          {text}
                        </span>
                      </div>
                    );
                  })}
                  {[
                    { label: "常用开头", items: style.openers },
                    { label: "口头禅", items: style.signature },
                    { label: "忌用写法", items: style.avoid },
                  ]
                    .filter((g) => (g.items ?? []).length > 0)
                    .map((g) => (
                      <div
                        key={g.label}
                        style={{
                          display: "flex",
                          gap: 14,
                          padding: "7px 0",
                          borderBottom: "1px dotted var(--rule-2)",
                        }}
                      >
                        <span
                          style={{
                            width: 72,
                            flexShrink: 0,
                            fontSize: 11.5,
                            color: "var(--ink-3)",
                          }}
                        >
                          {g.label}
                        </span>
                        <span style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                          {g.items.map((x, i) => (
                            <span key={i} className="chip">
                              {x}
                            </span>
                          ))}
                        </span>
                      </div>
                    ))}
                </div>
                <div style={{ marginTop: 12 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "baseline",
                      justifyContent: "space-between",
                      marginBottom: 6,
                    }}
                  >
                    <span className="eyebrow">不同题材的文风观察</span>
                    <span className="dim" style={{ fontSize: 11 }}>
                      一行一种写法，可补充适用场景
                    </span>
                  </div>
                  <textarea
                    className="textarea"
                    style={{ minHeight: 110, fontSize: 12.5, lineHeight: 1.8 }}
                    value={(style.variants ?? []).join("\n")}
                    placeholder="旧画像可重新分析，或在这里补充不同场景的文风。"
                    onChange={(e) => {
                      setStyle({ ...style, variants: e.target.value.split("\n") });
                      setDirty(true);
                    }}
                  />
                </div>
              </div>
            )}


        </div>
      )}
      {termEditor && <Modal title={terms.some(term => term.id === termEditor.id) ? "编辑词条" : "添加词条"} onClose={() => setTermEditor(null)}>
        <div className="field"><label htmlFor="term-name">名称</label><input id="term-name" className="input" value={termEditor.label} onChange={e => setTermEditor({ ...termEditor, label:e.target.value })} /></div>
        <div className="field"><label htmlFor="term-keywords">关键词与别名</label><input id="term-keywords" className="input" value={keywords} onChange={e => setKeywords(e.target.value)} placeholder="用顿号或空格分隔" /></div>
        {termEditor.note && <p className="hint">{termEditor.note}</p>}
        <div className="field"><label htmlFor="term-weight">权重 {termEditor.weight.toFixed(2)}</label><input id="term-weight" type="range" min={0.05} max={1} step={0.01} value={termEditor.weight} onChange={e => setTermEditor({ ...termEditor, weight:Number(e.target.value) })} /></div>
        <div className="inline-tools">{terms.some(term => term.id === termEditor.id) && <button className="btn" onClick={() => { setTerms(items => items.filter(item => item.id !== termEditor.id)); setDirty(true); setTermEditor(null); }}>删除词条</button>}
        <button className="btn btn-primary" disabled={!termEditor.label.trim()} onClick={applyTerm}>应用修改</button></div>
      </Modal>}
      {dirty && (
        <div className="pending-changes">
          <span style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
            有未保存的修改
          </span>
          <span className="dim" style={{ fontSize: 11.5 }}>
            保存后会重新归类待阅问题、更新契合度和重点队列，不会启动拟稿
          </span>
          <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
            <button
              className="btn btn-sm"
              onClick={() => {
                if (p.data) {
                  setTerms(p.data.terms);
                  setSummary(p.data.summary);
                  setStyle(p.data.style ?? null);
                  setDirty(false);
                }
              }}
            >
              <IconX size={12} /> 放弃
            </button>
            <button className="btn btn-sm btn-primary" onClick={save} disabled={busy}>
              保存
            </button>
          </div>
        </div>
      )}
    </div>
    </main>
  );
}

"use client";

import { useThemeCopy } from "@/lib/theme";

import React from "react";
import {
  Empty,
  IconGlobe,
  IconRefresh,
  SectionTitle,
  Spinner,
  Modal,
} from "@/components/ui";
import { api, openExternal, toast } from "@/lib/api";
import { useLoad } from "@/lib/hooks";
import type { Source } from "@/lib/types";

const KIND_LABEL: Record<string, string> = {
  wiki: "维基",
  official: "官方",
  community: "社区",
  media: "媒体",
  dataset: "数据",
  forum: "论坛",
};

const USE_LABEL: Record<string, string> = {
  fact: "查事实",
  image: "取图",
  data: "查数据",
};

export default function SourcesPage() {
  const t = useThemeCopy();
  const [domain, setDomain] = React.useState("all");
  const [filter, setFilter] = React.useState("all");
  const [detailId, setDetailId] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const saveLock = React.useRef(false);
  const loaded = useLoad<{ sources: Source[] }>(() => api.get("/api/sources"));
  const [list, setList] = React.useState<Source[]>([]);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    if (loaded.data) setList(loaded.data.sources);
  }, [loaded.data]);

  async function persist(next: Source[]) {
    if (saveLock.current) return;
    saveLock.current = true;
    setSaving(true);
    try {
      await api.put("/api/sources", { sources: next });
      setList(next);
    } catch (e) {
      toast(e instanceof Error ? e.message : "保存失败", "err");
    } finally { saveLock.current = false; setSaving(false); }
  }

  function toggle(id: string, enabled: boolean) {
    persist(list.map((s) => (s.id === id ? { ...s, enabled } : s)));
  }

  function setTrust(id: string, trust: number) {
    persist(list.map((s) => (s.id === id ? { ...s, trust } : s)));
  }

  async function rediscover() {
    setBusy(true);
    try {
      await api.post("/api/sources/discover");
      toast("正在按领域重新检索权威平台", "ok");
      setTimeout(() => loaded.reload(true), 5000);
    } catch (e) {
      toast(e instanceof Error ? e.message : "启动失败", "err");
    } finally {
      setBusy(false);
    }
  }

  const domains = Array.from(new Set(list.map((s) => s.domain)));

  const visible = list.filter(s => (domain === "all" || domain === s.domain) &&
    (filter === "all" || s.enabled === (filter === "enabled")));
  const detail = list.find(s => s.id === detailId);

  return <main className="page"><header className="page-head">
    <div><h1 className="page-title">{t("资料来源","典籍库")}</h1><p className="page-sub">{t("写回答草稿时会参考已启用的站点。","翰林院拟稿，依此册所列来源查证。")}</p></div>
    <button className="btn" onClick={rediscover} disabled={busy || saving}>{busy ? <Spinner /> : <IconRefresh size={14} />}{t("重新检索","访求典籍")}</button>
  </header><div className="page-body flows">
    <div className="list-tools"><select aria-label="筛选领域" className="select" value={domain} onChange={e => setDomain(e.target.value)}>
      <option value="all">全部领域</option>{domains.map(d => <option key={d} value={d}>{d || "未分类"}</option>)}</select>
      <div className="segmented">{[["all","全部"],["enabled","已启用"],["disabled","已停用"]].map(([key,label]) => <button key={key} aria-pressed={filter===key} onClick={() => setFilter(key)}>{label}</button>)}</div></div>
    {domains.map(d => {
      const sources = visible.filter(s => s.domain === d);
      if (!sources.length) return null;
      return <section key={d}><SectionTitle right={`${sources.length} 个来源`}>{d || "未分类"}</SectionTitle>
        <div className="surface"><div className="source-row question-columns"><span>站点</span><span>类型</span><span>启用</span><span /></div>
          {sources.map(s => <div className="source-row" key={s.id}><button className="source-name" onClick={() => setDetailId(s.id)}><IconGlobe size={17} /><span className="row-copy"><strong>{s.name}</strong><small>{s.baseUrl.replace(/^https?:\/\//,"").replace(/\/$/,"")}</small></span></button>
            <span>{KIND_LABEL[s.kind] || s.kind}</span><button className="toggle" aria-label={`启用 ${s.name}`} aria-pressed={s.enabled} data-on={s.enabled} disabled={saving || busy} onClick={() => toggle(s.id,!s.enabled)} />
            <button className="btn-icon" aria-label={`查看 ${s.name} 详情`} onClick={() => setDetailId(s.id)}>›</button></div>)}
        </div></section>;
    })}
    {!visible.length && <Empty glyph="源">{loaded.loading ? "正在读取来源…" : loaded.error || (list.length ? "当前筛选下没有来源。" : "暂无来源，可先分析领域画像，再检索相关站点。")}</Empty>}
    {detail && <Modal title={detail.name} sub={detail.domain} onClose={() => setDetailId("")}>
      <p>{detail.notes || "暂无说明。"}</p><dl className="detail-metrics"><dt>用途</dt><dd>{detail.useFor.map(u => USE_LABEL[u] || u).join("、") || "—"}</dd><dt>可信度</dt><dd>
        <select className="select" aria-label="可信度" value={detail.trust} disabled={saving || busy} onChange={e => setTrust(detail.id,Number(e.target.value))}>{[1,2,3,4,5].map(n => <option key={n} value={n}>{n} / 5</option>)}</select></dd></dl>
      <button className="btn" onClick={() => void openExternal(detail.baseUrl)}>打开来源网站 ↗</button>
    </Modal>}
  </div></main>;
}

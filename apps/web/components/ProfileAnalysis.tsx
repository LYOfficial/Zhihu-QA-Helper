"use client";

import React from "react";
import { IconSpark, Modal } from "./ui";

type Depth = "light" | "medium" | "deep" | "full";
export type AnalysisRequest = { depth: Depth; confirmed: boolean };

export default function ProfileAnalysis({ label, disabled, onStart }: {
  label: string;
  disabled: boolean;
  onStart: (request: AnalysisRequest) => void;
}) {
  const [depth, setDepth] = React.useState<Depth>("light");
  const [confirm, setConfirm] = React.useState(false);
  function start(confirmed: boolean) {
    setConfirm(false);
    onStart({ depth, confirmed });
  }
  return <div className="inline-tools">
    <select className="select" style={{width:"auto"}} aria-label="画像分析深度" value={depth} disabled={disabled}
      onChange={event => setDepth(event.target.value as Depth)}>
      <option value="light">浅分析</option>
      <option value="medium">中度分析</option>
      <option value="deep">深度分析</option>
      <option value="full">全量分析</option>
    </select>
    <button type="button" className="btn btn-primary" disabled={disabled}
      onClick={() => depth === "full" ? setConfirm(true) : start(false)}><IconSpark size={14} />{label}</button>
    {confirm && <Modal title="开始全量分析？" onClose={() => setConfirm(false)}>
      <p>助手会遍历你的历史作答，按领域研读代表作。回答越多，耗时越长，也会消耗更多大模型额度。</p>
      <div className="dialog-actions">
        <button className="btn" onClick={() => setConfirm(false)}>取消</button>
        <button className="btn btn-primary" disabled={disabled} onClick={() => start(true)}>继续全量分析</button>
      </div>
    </Modal>}
  </div>;
}

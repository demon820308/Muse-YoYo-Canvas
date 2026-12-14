import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import type { CanvasNode } from "../types";
import type { TelaConfigPayload, TelaTemplateItem } from "./TelaSetupModal";

type TelaNodeContent = {
  templateId?: string;
  prompt?: string;
  ratio?: string;
  megapixels?: number;
  duration?: number;
  steps?: number;
  seed?: number | null;
};

const RATIO_OPTIONS: Array<{ value: string; label: string; rw: number; rh: number }> = [
  { value: "16:9", label: "16:9 (Widescreen)", rw: 16, rh: 9 },
  { value: "9:16", label: "9:16 (竖屏)", rw: 9, rh: 16 },
  { value: "1:1", label: "1:1 (方形)", rw: 1, rh: 1 },
  { value: "4:3", label: "4:3", rw: 4, rh: 3 },
  { value: "3:4", label: "3:4", rw: 3, rh: 4 },
  { value: "3:2", label: "3:2", rw: 3, rh: 2 },
  { value: "2:3", label: "2:3", rw: 2, rh: 3 },
  { value: "21:9", label: "21:9 (宽银幕)", rw: 21, rh: 9 },
];

function computeTelaSizePreview(ratio: string, mp: number): string {
  const opt = RATIO_OPTIONS.find((r) => r.value === ratio) ?? RATIO_OPTIONS[0]!;
  const targetPx = Math.max(0.1, mp) * 1_000_000;
  const w = Math.max(256, Math.round(Math.sqrt(targetPx * (opt.rw / opt.rh)) / 32) * 32);
  const h = Math.max(256, Math.round((w * (opt.rh / opt.rw)) / 32) * 32);
  return `${w}×${h}`;
}

function parseTelaContent(raw: string | null | undefined): TelaNodeContent {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === "object" ? (obj as TelaNodeContent) : {};
  } catch {
    return {};
  }
}

function isImageScenario(scenario?: string): boolean {
  return scenario === "still" || scenario === "inpaint";
}

function shortFileName(p?: string): string {
  if (!p) return "";
  const parts = p.split(/[\\/]/);
  const base = parts[parts.length - 1] || p;
  return base.replace(/\.(safetensors|ckpt|pt|bin|gguf)$/i, "");
}
function framesForDurationPreview(sec: number): number {
  const target = Math.max(22, Math.round(sec * 24));
  const k = Math.max(1, Math.round((target - 5) / 17));
  return k * 17 + 5;
}

export function TelaNodeBody({
  node,
  inputs,
  generating,
  onPatchNode,
  onRunTela,
  onStopNode,
}: {
  node: CanvasNode;
  inputs: CanvasNode[];
  generating: boolean;
  onPatchNode: (id: string, patch: Partial<CanvasNode>) => void;
  onRunTela: (node: CanvasNode) => void;
  onStopNode: (node: CanvasNode) => void;
}) {
  const queryClient = useQueryClient();
  const cfg = useMemo(() => parseTelaContent(node.content), [node.content]);
  const [switching, setSwitching] = useState(false);
  const [showParams, setShowParams] = useState(true);
  const [showModelInfo, setShowModelInfo] = useState(false);

  const { data: telaCfg } = useQuery<TelaConfigPayload>({
    queryKey: ["tela-config"],
    queryFn: async () => {
      const res = await fetch("/tela/config");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    staleTime: 15_000,
    retry: false,
  });

  const { data: tplData, refetch, isFetching } = useQuery<{
    ok: boolean;
    templates: TelaTemplateItem[];
  }>({
    queryKey: ["tela-templates"],
    queryFn: async () => {
      const res = await fetch("/tela/templates");
      if (!res.ok) return { ok: false, templates: [] };
      return res.json();
    },
    staleTime: 10_000,
    retry: false,
  });

  const templates = tplData?.templates ?? [];
  const selectedTpl = useMemo(
    () => templates.find((t) => t.id === cfg.templateId) ?? null,
    [templates, cfg.templateId],
  );

  const running =
    generating || node.genStatus === "working" || node.genStatus === "queued";
  const [progress, setProgress] = useState<{
    state: string;
    progress: number;
    phase: string | null;
    step: number | null;
    totalSteps: number | null;
    secPerStep: number | null;
    vramUsedGb: number | null;
    vramTotalGb: number | null;
    elapsedSec: number | null;
    recentLogs: string[];
  } | null>(null);
  const [showLogs, setShowLogs] = useState(false);

  useEffect(() => {
    if (!running) {
      setProgress(null);
      return;
    }
    let alive = true;
    const poll = async () => {
      try {
        const d = await api.getTelaProgress({ nodeId: node.id });
        if (alive && d) {
          setProgress({
            state: d.state,
            progress: d.progress ?? 0,
            phase: d.phase ?? null,
            step: d.step ?? null,
            totalSteps: d.totalSteps ?? null,
            secPerStep: d.secPerStep ?? null,
            vramUsedGb: d.vramUsedGb ?? null,
            vramTotalGb: d.vramTotalGb ?? null,
            elapsedSec: d.elapsedSec ?? null,
            recentLogs: d.recentLogs ?? [],
          });
        }
      } catch {
        // ignore transient errors
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 1000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [running, node.id]);

  const saveCfg = (next: TelaNodeContent, title?: string) => {
    const patch: Partial<CanvasNode> = { content: JSON.stringify(next) };
    if (title) patch.title = title;
    onPatchNode(node.id, patch);
  };

  const isTelaActive = (telaCfg?.config?.activeLocalEngine ?? "comfyui") === "tela";
  const mediaInputs = inputs.filter(
    (n) => n.type === "image" || n.type === "video" || n.type === "audio",
  );
  const textInputs = inputs.filter((n) => n.type === "text" || n.type === "config");

  const isImage = isImageScenario(selectedTpl?.scenario);
  const activeRatio = cfg.ratio ?? (isImage ? "1:1" : "16:9");
  const activeMp = cfg.megapixels ?? (isImage ? 1.0 : 0.6);
  const sizePreview = computeTelaSizePreview(activeRatio, activeMp);
  const tplSteps = selectedTpl?.snapshot?.form?.steps;
  const activeSteps = cfg.steps ?? (typeof tplSteps === "number" ? tplSteps : undefined);
  const activeDuration = cfg.duration ?? 5;

  const handleSwitchToTela = async () => {
    setSwitching(true);
    try {
      await fetch("/tela/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ activeLocalEngine: "tela", enabled: true }),
      });
      await queryClient.invalidateQueries({ queryKey: ["tela-config"] });
    } finally {
      setSwitching(false);
    }
  };

  return (
    <div
      data-canvas-no-zoom
      className="flex h-full min-h-0 flex-col gap-1.5 px-2.5 pb-2 text-xs text-[var(--text)]"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {!isTelaActive ? (
        <div className="flex shrink-0 items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-200">
          <span>当前本地引擎为 ComfyUI</span>
          <button
            type="button"
            disabled={switching}
            onClick={() => void handleSwitchToTela()}
            className="shrink-0 rounded bg-amber-500/30 px-1.5 py-0.5 font-medium text-amber-100 hover:bg-amber-500/50"
          >
            {switching ? "切换中…" : "切回 Tela"}
          </button>
        </div>
      ) : null}

      {/* 模板选择行 */}
      <div className="flex shrink-0 items-center gap-1">
        <select
          value={cfg.templateId ?? ""}
          onChange={(e) => {
            const id = e.target.value;
            const tpl = templates.find((t) => t.id === id);
            saveCfg(
              { ...cfg, templateId: id || undefined },
              tpl ? `Tela · ${tpl.name}` : "Tela 模板",
            );
          }}
          className="min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--surface-2)] px-2 py-1 text-xs text-[var(--text)] outline-none focus:border-[var(--accent)]"
        >
          <option value="">选择 Tela 用户模板…</option>
          {templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.snapshot?.accelMode === "tela" ? "[Tela加速] " : "[常规] "}
              {t.name} ({t.scenario})
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => void refetch()}
          disabled={isFetching}
          title="刷新 Tela 模板列表"
          className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--surface-2)] px-2 py-1 text-[11px] text-[var(--dim)] hover:text-[var(--text)]"
        >
          {isFetching ? "…" : "↻"}
        </button>
      </div>

      {/* 中间可滚动参数与输入区，保证顶部模板选择与底部运行按钮始终可见 */}
      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-0.5">
        {/* 基础参数折叠区（对齐 ComfyUI 节点样式） */}
      <div className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--surface-2)]/60">
        <button
          type="button"
          onClick={() => setShowParams((v) => !v)}
          className="flex w-full items-center justify-between px-2 py-1 text-[11px] text-[var(--dim)] hover:text-[var(--text)]"
        >
          <span className="truncate tabular-nums">
            {sizePreview}
            {activeSteps ? ` · 步数:${activeSteps}` : ""}
            {!isImage ? ` · 时长:${activeDuration}s (${framesForDurationPreview(activeDuration)}帧)` : ""}
          </span>
          <span className="ml-1 text-[10px]">{showParams ? "▲" : "▼"}</span>
        </button>

        {showParams ? (
          <div className="space-y-1.5 border-t border-[var(--border)] px-2 py-1.5 text-[11px]">
            <div>
              <div className="mb-0.5 flex items-center justify-between text-[var(--dim)]">
                <span>宽高比</span>
                <span className="tabular-nums text-[var(--text)]">{sizePreview}</span>
              </div>
              <select
                value={activeRatio}
                onChange={(e) => saveCfg({ ...cfg, ratio: e.target.value })}
                className="w-full rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[11px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
              >
                {RATIO_OPTIONS.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <div className="mb-0.5 text-[var(--dim)]">分辨率 (MP)</div>
                <input
                  type="number"
                  step={0.1}
                  min={0.2}
                  max={16}
                  value={activeMp}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    saveCfg({
                      ...cfg,
                      megapixels: Number.isFinite(v) ? Math.min(16, Math.max(0.2, v)) : undefined,
                    });
                  }}
                  className="w-full rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[11px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
                />
              </div>

              <div>
                <div className="mb-0.5 text-[var(--dim)]">步数</div>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={cfg.steps ?? ""}
                  placeholder={typeof tplSteps === "number" ? String(tplSteps) : "模板默认"}
                  onChange={(e) => {
                    const v = e.target.value.trim();
                    saveCfg({
                      ...cfg,
                      steps: v ? Math.max(1, parseInt(v, 10) || 1) : undefined,
                    });
                  }}
                  className="w-full rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[11px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
                />
              </div>

              {!isImage ? (
                <div>
                  <div className="mb-0.5 text-[var(--dim)]">时长（秒）</div>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={cfg.duration ?? 5}
                    onChange={(e) => {
                      const v = parseInt(e.target.value, 10);
                      saveCfg({
                        ...cfg,
                        duration: Number.isFinite(v) ? Math.min(20, Math.max(1, v)) : 5,
                      });
                    }}
                    className="w-full rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[11px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
              ) : null}

              <div className={isImage ? "col-span-2" : ""}>
                <div className="mb-0.5 text-[var(--dim)]">随机种子</div>
                <input
                  type="number"
                  min={0}
                  value={cfg.seed ?? ""}
                  placeholder="随机（留空）"
                  onChange={(e) => {
                    const v = e.target.value.trim();
                    saveCfg({
                      ...cfg,
                      seed: v ? Math.max(0, parseInt(v, 10) || 0) : null,
                    });
                  }}
                  className="w-full rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[11px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {/* 模型与 LoRA 折叠区 */}
      {selectedTpl ? (() => {
        const snap = selectedTpl.snapshot;
        const form = snap?.form;
        const ckpt = shortFileName(form?.checkpoint);
        const te = shortFileName(form?.textEncoder);
        const loras = Array.isArray(snap?.loras) ? snap!.loras.filter((l) => l?.file) : [];
        return (
          <div className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--surface-2)]/60">
            <button
              type="button"
              onClick={() => setShowModelInfo((v) => !v)}
              className="flex w-full items-center justify-between px-2 py-1 text-[11px] text-[var(--dim)] hover:text-[var(--text)]"
            >
              <span className="font-medium">模型与 LoRA</span>
              <span className="flex items-center gap-1.5 text-[10px]">
                <span>{loras.length > 0 ? `${loras.length} LoRA` : "无 LoRA"}</span>
                <span>{showModelInfo ? "▲" : "▼"}</span>
              </span>
            </button>
            {showModelInfo ? (
              <div className="space-y-1.5 border-t border-[var(--border)] px-2 py-1.5 text-[10px]">
                {ckpt ? (
                  <div title={form?.checkpoint}>
                    <div className="mb-0.5 text-[var(--dim)]">主模型</div>
                    <div className="truncate rounded border border-[var(--border)]/60 bg-[var(--surface)]/70 px-1.5 py-1 font-mono text-[var(--text)]">
                      {ckpt}
                    </div>
                  </div>
                ) : null}
                {te ? (
                  <div title={form?.textEncoder}>
                    <div className="mb-0.5 text-[var(--dim)]">文本编码</div>
                    <div className="truncate rounded border border-[var(--border)]/60 bg-[var(--surface)]/70 px-1.5 py-1 font-mono text-[var(--text)]">
                      {te}
                    </div>
                  </div>
                ) : null}
                <div>
                  <div className="mb-0.5 text-[var(--dim)]">LoRA</div>
                  {loras.length > 0 ? (
                    <div className="space-y-1">
                      {loras.map((l, idx) => (
                        <div
                          key={idx}
                          className="flex items-center justify-between gap-2 rounded border border-[var(--border)]/60 bg-[var(--surface)]/70 px-1.5 py-1"
                          title={l.file}
                        >
                          <span className="min-w-0 truncate font-mono text-[var(--text)]">
                            {shortFileName(l.file)}
                          </span>
                          <span className="shrink-0 rounded bg-[var(--surface-2)] px-1 py-0.5 text-[9px] tabular-nums text-[var(--dim)]">
                            {typeof l.strength === "number" ? `×${l.strength}` : ""}
                            {l.mode ? ` · ${l.mode}` : ""}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="rounded border border-[var(--border)]/60 bg-[var(--surface)]/40 px-1.5 py-1 text-[var(--dim)]">
                      未挂载 LoRA
                    </div>
                  )}
                </div>
                {form?.sampler || form?.vramBudget || snap?.accelMode ? (
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {snap?.accelMode ? (
                      <span className="rounded bg-[var(--surface)] px-1.5 py-0.5 text-[9px] text-[var(--dim)]">
                        {snap.accelMode === "tela" ? "Tela 加速" : "常规模式"}
                      </span>
                    ) : null}
                    {form?.sampler ? (
                      <span className="rounded bg-[var(--surface)] px-1.5 py-0.5 text-[9px] text-[var(--dim)]">
                        {form.sampler}
                      </span>
                    ) : null}
                    {form?.vramBudget ? (
                      <span className="rounded bg-[var(--surface)] px-1.5 py-0.5 text-[9px] text-[var(--dim)]">
                        VRAM {form.vramBudget}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })() : null}

      {/* 连入参考素材与文本列表 */}
      {mediaInputs.length > 0 || textInputs.length > 0 ? (
        <div className="shrink-0 space-y-1 text-[10px]">
          {mediaInputs.map((m, idx) => (
            <div
              key={m.id}
              className="flex items-center justify-between rounded border border-[var(--border)] bg-[var(--surface-2)]/60 px-2 py-1"
            >
              <span className="truncate text-[var(--text)]">
                {m.seq != null ? `#${m.seq} ` : ""}
                {m.title || "参考素材"}
              </span>
              <span className="ml-1.5 shrink-0 text-[var(--dim)]">
                {m.type} · #{idx + 1}
              </span>
            </div>
          ))}
          {textInputs.map((t) => (
            <div
              key={t.id}
              className="flex items-center justify-between rounded border border-[var(--border)] bg-[var(--surface-2)]/60 px-2 py-1"
            >
              <span className="truncate text-[var(--text)]">
                {t.seq != null ? `#${t.seq} ` : ""}
                {t.title || "文本节点"}
              </span>
              <span className="ml-1.5 shrink-0 text-[var(--dim)]">text</span>
            </div>
          ))}
        </div>
      ) : null}

      {/* 提示词输入框 */}
      <textarea
        value={cfg.prompt ?? ""}
        onChange={(e) => saveCfg({ ...cfg, prompt: e.target.value })}
        placeholder={
          textInputs.length > 0
            ? "已连入文本节点，可在此追加提示词或留空…"
            : "输入提示词（参考素材自动按 <Picture 1>/<Video 1> 绑定）"
        }
        rows={2}
        className="min-h-[46px] w-full shrink-0 resize-none rounded-md border border-[var(--border)] bg-[var(--surface-2)] px-2 py-1 text-[11px] leading-relaxed text-[var(--text)] outline-none focus:border-[var(--accent)]"
      />
      </div>

      {running && progress ? (
        <div className="shrink-0 space-y-1 rounded-md border border-[var(--border)] bg-[var(--surface-2)]/70 p-2">
          <div className="flex items-center justify-between text-[10px]">
            <span className="font-medium text-[var(--text)]">
              {progress.state === "queued"
                ? "排队中"
                : progress.phase === "encode"
                  ? "文本编码 (encode)"
                  : progress.phase === "sampling"
                    ? "采样去噪 (sampling)"
                    : progress.phase === "decode"
                      ? "视频解码 (decode)"
                      : progress.phase || "生成中"}
              {progress.step != null && progress.totalSteps != null
                ? ` · ${progress.step}/${progress.totalSteps} 步`
                : ""}
            </span>
            <span className="tabular-nums text-[var(--dim)]">{progress.progress}%</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-3)]">
            <div
              className="h-full bg-[var(--accent)] transition-all"
              style={{ width: `${Math.max(4, progress.progress)}%` }}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-2 text-[10px] tabular-nums text-[var(--dim)]">
            <span>
              {progress.elapsedSec != null ? `已用 ${progress.elapsedSec.toFixed(1)}s` : "准备中"}
              {progress.secPerStep != null ? ` · ${progress.secPerStep.toFixed(2)}s/步` : ""}
              {progress.vramUsedGb != null && progress.vramTotalGb != null
                ? ` · VRAM ${progress.vramUsedGb.toFixed(1)}/${progress.vramTotalGb.toFixed(1)}G`
                : ""}
            </span>
            {progress.recentLogs.length > 0 ? (
              <button
                type="button"
                onClick={() => setShowLogs((v) => !v)}
                className="text-[var(--accent)] hover:underline"
              >
                {showLogs ? "收起日志" : "日志详情"}
              </button>
            ) : null}
          </div>
          {showLogs && progress.recentLogs.length > 0 ? (
            <div className="max-h-20 overflow-y-auto rounded bg-black/40 p-1.5 font-mono text-[9px] leading-tight text-[var(--dim)]">
              {progress.recentLogs.map((line, i) => (
                <div key={i} className="truncate" title={line}>
                  {line}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {node.genStatus === "failed" && node.genError ? (
        <p className="line-clamp-2 shrink-0 text-[10px] text-[var(--danger)]">
          {node.genError}
        </p>
      ) : null}

      <div className="mt-auto flex shrink-0 items-center justify-end gap-1.5 pt-0.5">
        {running ? (
          <button
            type="button"
            onClick={() => onStopNode(node)}
            className="w-full rounded-md border border-[var(--danger)]/50 bg-[var(--danger-soft)] py-1.5 text-[11px] font-medium text-[var(--danger)] hover:opacity-90"
          >
            停止生成
          </button>
        ) : (
          <button
            type="button"
            disabled={!cfg.templateId}
            onClick={() => onRunTela(node)}
            className="w-full rounded-md bg-[var(--accent)] py-1.5 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-40"
          >
            运行 Tela 模板
          </button>
        )}
      </div>
    </div>
  );
}

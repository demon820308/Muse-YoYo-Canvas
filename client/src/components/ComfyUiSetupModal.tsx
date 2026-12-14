import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { IconX } from "../icons";

export type ComfyUiConfigPayload = {
  config: {
    enabled: boolean;
    baseUrl: string;
    workflowsDir: string;
    defaultImageWorkflowId: string | null;
    defaultVideoWorkflowId: string | null;
    nodeEngines: Record<string, "muse" | "comfyui" | "tela">;
    recentUrls?: string[];
  };
  status: {
    ok: boolean;
    baseUrl: string;
    version?: string;
    vramFreeMb?: number;
    vramTotalMb?: number;
    error?: string;
  };
};

export function ComfyUiSetupModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [enabled, setEnabled] = useState(true);
  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:8188");
  const [workflowsDir, setWorkflowsDir] = useState("");
  const [defaultImageWorkflowId, setDefaultImageWorkflowId] = useState<string>("");
  const [defaultVideoWorkflowId, setDefaultVideoWorkflowId] = useState<string>("");
  const [recentUrls, setRecentUrls] = useState<string[]>([]);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<ComfyUiConfigPayload["status"] | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const { data: cfgData, refetch } = useQuery<ComfyUiConfigPayload>({
    queryKey: ["comfyui-config"],
    queryFn: async () => {
      const res = await fetch("/comfyui/config");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    enabled: open,
    staleTime: 5_000,
  });

  const { data: wfData } = useQuery({
    queryKey: ["yoyo-workflows"],
    queryFn: () => api.listWorkflows({}),
    enabled: open,
    staleTime: 10_000,
  });

  useEffect(() => {
    if (!cfgData) return;
    setEnabled(cfgData.config.enabled);
    setBaseUrl(cfgData.config.baseUrl);
    setWorkflowsDir(cfgData.config.workflowsDir);
    setDefaultImageWorkflowId(cfgData.config.defaultImageWorkflowId ?? "");
    setDefaultVideoWorkflowId(cfgData.config.defaultVideoWorkflowId ?? "");
    setRecentUrls(cfgData.config.recentUrls ?? []);
    setTestResult(cfgData.status);
  }, [cfgData]);

  if (!open) return null;

  const workflows = wfData?.workflows ?? [];

  const handleTest = async () => {
    setTesting(true);
    setSaveError(null);
    try {
      const res = await fetch("/comfyui/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl }),
      });
      const data = await res.json();
      if (data?.status) setTestResult(data.status);
    } catch (err) {
      setTestResult({
        ok: false,
        baseUrl,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch("/comfyui/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled,
          baseUrl: baseUrl.trim(),
          workflowsDir: workflowsDir.trim(),
          defaultImageWorkflowId: defaultImageWorkflowId || null,
          defaultVideoWorkflowId: defaultVideoWorkflowId || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSaveError(data?.error || `保存失败 (${res.status})`);
        return;
      }
      if (data?.status) setTestResult(data.status);
      await queryClient.invalidateQueries({ queryKey: ["comfyui-config"] });
      await queryClient.invalidateQueries({ queryKey: ["yoyo-workflows"] });
      await refetch();
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="ComfyUI 设置"
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] pb-3">
          <div>
            <h2 className="text-base font-semibold">ComfyUI 引擎设置</h2>
            <p className="text-xs text-[var(--dim)]">
              支持本机或局域网 ComfyUI，与 YoYo桥并行工作：可拖入「ComfyUI工作流」节点或直接切换生图/生视频引擎
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--dim)] hover:bg-[var(--hover)] hover:text-[var(--text)]"
            aria-label="关闭"
          >
            <IconX size={16} />
          </button>
        </div>

        <div className="mt-4 space-y-3.5 text-sm">
          <div className="flex items-center justify-between rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5">
            <div>
              <div className="text-[13px] font-medium">启用 ComfyUI 通道</div>
              <div className="text-[11px] text-[var(--dim)]">
                关闭后所有生图/生视频节点均回落至 Muse YoYo桥
              </div>
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="h-4 w-4 accent-[var(--accent)]"
              />
              <span>{enabled ? "已启用" : "已停用"}</span>
            </label>
          </div>

          <label className="block space-y-1">
            <span className="text-xs font-medium text-[var(--dim)]">
              ComfyUI 服务地址（支持本机或局域网 IP，如 192.168.1.50:8188）
            </span>
            <div className="flex gap-2">
              <input
                type="text"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="http://127.0.0.1:8188"
                className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-2.5 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
              />
              <button
                type="button"
                onClick={() => void handleTest()}
                disabled={testing}
                className="shrink-0 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1.5 text-xs hover:bg-[var(--hover)] disabled:opacity-50"
              >
                {testing ? "检测中…" : "测试连接"}
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <button
                type="button"
                onClick={() => setBaseUrl("http://127.0.0.1:8188")}
                className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                  baseUrl.trim() === "http://127.0.0.1:8188"
                    ? "border-[var(--accent)] bg-[var(--accent)]/15 text-[var(--text)]"
                    : "border-[var(--border)] bg-[var(--surface-2)] text-[var(--dim)] hover:text-[var(--text)]"
                }`}
              >
                本机 (127.0.0.1:8188)
              </button>
              {recentUrls
                .filter((u) => u !== "http://127.0.0.1:8188")
                .map((u) => (
                  <button
                    key={u}
                    type="button"
                    onClick={() => setBaseUrl(u)}
                    className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                      baseUrl.trim() === u
                        ? "border-[var(--accent)] bg-[var(--accent)]/15 text-[var(--text)]"
                        : "border-[var(--border)] bg-[var(--surface-2)] text-[var(--dim)] hover:text-[var(--text)]"
                    }`}
                  >
                    {u.replace(/^https?:\/\//i, "")}
                  </button>
                ))}
            </div>
            <p className="text-[11px] text-[var(--dim)]">
              连接局域网机器时，请在对方 ComfyUI 启动参数加上 --listen 0.0.0.0 并放行端口
            </p>
          </label>

          {testResult ? (
            <div
              className={`rounded-lg px-3 py-2 text-xs ${
                testResult.ok
                  ? "bg-emerald-500/10 text-emerald-400"
                  : "bg-red-500/10 text-red-400"
              }`}
            >
              {testResult.ok
                ? `已连接 ComfyUI ${testResult.version ? `v${testResult.version}` : ""}${
                    testResult.vramTotalMb
                      ? ` · 显存 ${testResult.vramFreeMb ?? "?"}/${testResult.vramTotalMb} MB`
                      : ""
                  }`
                : `未连接：${testResult.error ?? "无法访问 ComfyUI"}`}
            </div>
          ) : null}

          <label className="block space-y-1">
            <span className="text-xs font-medium text-[var(--dim)]">
              本地工作流扫描目录（每行一个，支持多个；连局域网 ComfyUI 时可留空或填共享路径）
            </span>
            <textarea
              rows={3}
              value={workflowsDir}
              onChange={(e) => setWorkflowsDir(e.target.value)}
              placeholder={"每行填写一个目录，例如：\nK:\\ComfyUi\\ComfyUI\\ComfyUI\\user\\default\\workflows\n\\\\192.168.1.50\\ComfyUI\\user\\default\\workflows"}
              className="w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-2.5 py-1.5 font-mono text-xs outline-none focus:border-[var(--accent)]"
            />
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-xs font-medium text-[var(--dim)]">
                默认生图工作流（供生图节点切换 ComfyUI 时使用）
              </span>
              <select
                value={defaultImageWorkflowId}
                onChange={(e) => setDefaultImageWorkflowId(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-2 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
              >
                <option value="">自动匹配首个生图工作流</option>
                {workflows.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-[var(--dim)]">
                默认生视频工作流（供生视频节点切换 ComfyUI 时使用）
              </span>
              <select
                value={defaultVideoWorkflowId}
                onChange={(e) => setDefaultVideoWorkflowId(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-2 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
              >
                <option value="">自动匹配首个视频工作流</option>
                {workflows.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {saveError ? (
            <p className="text-xs text-[var(--danger)]">{saveError}</p>
          ) : null}
        </div>

        <div className="mt-5 flex justify-end gap-2 border-t border-[var(--border)] pt-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs hover:bg-[var(--hover)]"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving}
            className="rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-[var(--accent-ink)] hover:opacity-90 disabled:opacity-50"
          >
            {saving ? "保存中…" : "保存设置"}
          </button>
        </div>
      </div>
    </div>
  );
}

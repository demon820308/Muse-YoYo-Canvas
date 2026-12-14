import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { IconX } from "../icons";

export type TelaTemplateItem = {
  id: string;
  name: string;
  scenario: string;
  builtin?: boolean;
  snapshot?: {
    scenario?: string;
    accelMode?: string;
    engineMode?: string;
    loras?: Array<{
      file?: string;
      strength?: number;
      mode?: string;
    }>;
    form?: {
      checkpoint?: string;
      textEncoder?: string;
      sampler?: string;
      vramBudget?: string;
      steps?: number;
      size?: string;
      frames?: number;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
};

export type TelaConfigPayload = {
  config: {
    activeLocalEngine: "comfyui" | "tela";
    enabled: boolean;
    baseUrl: string;
    defaultImageTemplateId: string | null;
    defaultVideoTemplateId: string | null;
    recentUrls?: string[];
  };
  status: {
    ok: boolean;
    baseUrl: string;
    telaInstalled?: boolean;
    residentState?: string;
    residentReady?: boolean;
    vramFreeMb?: number | null;
    vramTotalMb?: number | null;
    error?: string;
  };
};

function isImageScenario(scenario: string): boolean {
  return scenario === "still" || scenario === "inpaint";
}

export function TelaSetupModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [enabled, setEnabled] = useState(true);
  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:3000");
  const [defaultImageTemplateId, setDefaultImageTemplateId] = useState("");
  const [defaultVideoTemplateId, setDefaultVideoTemplateId] = useState("");
  const [recentUrls, setRecentUrls] = useState<string[]>([]);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<TelaConfigPayload["status"] | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const { data: cfgData } = useQuery<TelaConfigPayload>({
    queryKey: ["tela-config"],
    queryFn: async () => {
      const res = await fetch("/tela/config");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    enabled: open,
    staleTime: 5_000,
  });

  const { data: tplData } = useQuery<{ ok: boolean; templates: TelaTemplateItem[] }>({
    queryKey: ["tela-templates"],
    queryFn: async () => {
      const res = await fetch("/tela/templates");
      if (!res.ok) return { ok: false, templates: [] };
      return res.json();
    },
    enabled: open,
    staleTime: 10_000,
  });

  useEffect(() => {
    if (!cfgData) return;
    setEnabled(cfgData.config.enabled);
    setBaseUrl(cfgData.config.baseUrl);
    setDefaultImageTemplateId(cfgData.config.defaultImageTemplateId ?? "");
    setDefaultVideoTemplateId(cfgData.config.defaultVideoTemplateId ?? "");
    setRecentUrls(cfgData.config.recentUrls ?? []);
    setTestResult(cfgData.status);
  }, [cfgData]);

  if (!open) return null;

  const templates = tplData?.templates ?? [];
  const imageTemplates = templates.filter((t) => isImageScenario(t.scenario));
  const videoTemplates = templates.filter((t) => !isImageScenario(t.scenario));

  const handleTest = async () => {
    setTesting(true);
    setSaveError(null);
    try {
      const res = await fetch("/tela/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl }),
      });
      const data = (await res.json()) as { status?: TelaConfigPayload["status"] };
      if (data.status) setTestResult(data.status);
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
      const res = await fetch("/tela/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled,
          baseUrl,
          defaultImageTemplateId: defaultImageTemplateId || null,
          defaultVideoTemplateId: defaultVideoTemplateId || null,
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        status?: TelaConfigPayload["status"];
      };
      if (!res.ok) {
        setSaveError(data.error ?? `HTTP ${res.status}`);
        return;
      }
      if (data.status) setTestResult(data.status);
      await queryClient.invalidateQueries({ queryKey: ["tela-config"] });
      await queryClient.invalidateQueries({ queryKey: ["tela-templates"] });
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--text)]">
              Tela 本地引擎设置
            </h2>
            <p className="mt-0.5 text-[11px] text-[var(--dim)]">
              连接本地 Tela-Web（按用户模板执行生图 / 生视频）
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--dim)] hover:bg-[var(--hover)] hover:text-[var(--text)]"
            aria-label="关闭"
          >
            <IconX size={16} />
          </button>
        </div>

        <div className="space-y-3.5 text-[12px]">
          <label className="flex items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2">
            <span className="font-medium text-[var(--text)]">启用 Tela 引擎</span>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-4 w-4 accent-[var(--accent)]"
            />
          </label>

          <div>
            <label className="mb-1 block font-medium text-[var(--text)]">
              Tela-Web 服务地址
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="http://127.0.0.1:3000"
                className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-2.5 py-1.5 text-[12px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
              />
              <button
                type="button"
                onClick={() => void handleTest()}
                disabled={testing}
                className="rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1.5 text-[12px] font-medium text-[var(--text)] hover:bg-[var(--hover)] disabled:opacity-50"
              >
                {testing ? "测试中…" : "测试连接"}
              </button>
            </div>
            {recentUrls.length > 0 ? (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {recentUrls.map((u) => (
                  <button
                    key={u}
                    type="button"
                    onClick={() => setBaseUrl(u)}
                    className="rounded border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--dim)] hover:text-[var(--text)]"
                  >
                    {u}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {testResult ? (
            <div
              className={`rounded-lg border px-3 py-2 text-[11px] ${
                testResult.ok
                  ? "border-[var(--teal)]/40 bg-[var(--teal)]/10 text-[var(--teal)]"
                  : "border-[var(--danger)]/40 bg-[var(--danger-soft)] text-[var(--danger)]"
              }`}
            >
              {testResult.ok ? (
                <span>
                  已连接 {testResult.baseUrl}
                  {testResult.residentState ? ` · 常驻服务: ${testResult.residentState}` : ""}
                  {typeof testResult.vramTotalMb === "number" &&
                  typeof testResult.vramFreeMb === "number"
                    ? ` · 显存剩余 ${(testResult.vramFreeMb / 1024).toFixed(1)}/${(testResult.vramTotalMb / 1024).toFixed(1)} GB`
                    : ""}
                </span>
              ) : (
                <span>连接失败：{testResult.error || "无法访问 Tela-Web"}</span>
              )}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-medium text-[var(--text)]">
                默认生图模板（图片节点用）
              </label>
              <select
                value={defaultImageTemplateId}
                onChange={(e) => setDefaultImageTemplateId(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-2.5 py-1.5 text-[12px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
              >
                <option value="">自动匹配首个图片模板</option>
                {imageTemplates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.snapshot?.accelMode === "tela" ? "[Tela加速] " : "[常规] "}
                    {t.name} ({t.scenario})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block font-medium text-[var(--text)]">
                默认生视频模板（视频节点用）
              </label>
              <select
                value={defaultVideoTemplateId}
                onChange={(e) => setDefaultVideoTemplateId(e.target.value)}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-2.5 py-1.5 text-[12px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
              >
                <option value="">自动匹配首个视频模板</option>
                {videoTemplates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.snapshot?.accelMode === "tela" ? "[Tela加速] " : "[常规] "}
                    {t.name} ({t.scenario})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {saveError ? (
            <p className="text-[11px] text-[var(--danger)]">{saveError}</p>
          ) : null}
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--text)] hover:bg-[var(--hover)]"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving}
            className="rounded-lg bg-[var(--accent)] px-4 py-1.5 text-[12px] font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}

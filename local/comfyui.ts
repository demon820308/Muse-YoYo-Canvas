// [yoyo-local] ComfyUI HTTP client, configuration, and /comfyui/* route handler.

import { existsSync, readFileSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";
import { basename, resolve } from "node:path";
import { atomicWriteFileSync } from "./atomic-write";
import { DATA_DIR } from "./config";

export type NodeGenEngine = "muse" | "comfyui" | "tela";

export type ComfyUiConfig = {
  enabled: boolean;
  baseUrl: string;
  workflowsDir: string;
  defaultImageWorkflowId: string | null;
  defaultVideoWorkflowId: string | null;
  nodeEngines: Record<string, NodeGenEngine>;
  recentUrls: string[];
};

const DEFAULT_COMFY_URL = "http://127.0.0.1:8188";
const OBJECT_INFO_TTL_MS = 30_000;
export const COMFY_WS_CLIENT_ID = "yoyo-muse-local";

export type ComfyProgress = {
  state: string;
  value: number;
  max: number;
  percent: number;
  node: string | null;
};

const promptProgressMap = new Map<string, ComfyProgress>();
let comfyWs: WebSocket | null = null;
let comfyWsUrl = "";

export function getComfyProgress(promptId: string): ComfyProgress | null {
  return promptProgressMap.get(promptId) ?? null;
}

function ensureComfyWs(baseUrl: string): void {
  if (typeof WebSocket === "undefined") return;
  const wsUrl = `${baseUrl.replace(/^http/i, "ws")}/ws?clientId=${encodeURIComponent(COMFY_WS_CLIENT_ID)}`;
  if (comfyWs && comfyWsUrl === wsUrl && (comfyWs.readyState === WebSocket.OPEN || comfyWs.readyState === WebSocket.CONNECTING)) {
    return;
  }
  try {
    comfyWs?.close();
  } catch {
    // ignore
  }
  comfyWsUrl = wsUrl;
  try {
    const ws = new WebSocket(wsUrl);
    comfyWs = ws;
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const msg = JSON.parse(ev.data) as { type?: string; data?: Record<string, any> };
        const d = msg.data;
        const pid = typeof d?.prompt_id === "string" ? d.prompt_id : "";
        if (!pid) return;
        if (msg.type === "execution_start") {
          promptProgressMap.set(pid, { state: "running", value: 0, max: 0, percent: 0, node: null });
        } else if (msg.type === "executing") {
          const cur = promptProgressMap.get(pid) ?? { state: "running", value: 0, max: 0, percent: 0, node: null };
          const node = d?.node != null ? String(d.node) : null;
          if (node === null) {
            promptProgressMap.delete(pid);
          } else {
            promptProgressMap.set(pid, { ...cur, state: "running", node });
          }
        } else if (msg.type === "progress") {
          const val = Number(d?.value ?? 0);
          const max = Number(d?.max ?? 0);
          const pct = max > 0 ? Math.round((val * 100) / max) : 0;
          const cur = promptProgressMap.get(pid) ?? { state: "running", value: 0, max: 0, percent: 0, node: null };
          promptProgressMap.set(pid, {
            state: "running",
            value: val,
            max,
            percent: Math.max(0, Math.min(100, pct)),
            node: d?.node != null ? String(d.node) : cur.node,
          });
        } else if (msg.type === "execution_success" || msg.type === "execution_error" || msg.type === "execution_interrupted") {
          promptProgressMap.delete(pid);
        }
      } catch {
        // ignore malformed ws frame
      }
    };
    ws.onclose = () => {
      if (comfyWs === ws) comfyWs = null;
    };
    ws.onerror = () => {
      if (comfyWs === ws) comfyWs = null;
    };
  } catch {
    comfyWs = null;
  }
}

let objectInfoCache: {
  baseUrl: string;
  data: Record<string, any> | null;
  ts: number;
} = { baseUrl: "", data: null, ts: 0 };

function comfyConfigPath(): string {
  const root = process.env.YOYO_LOCAL_ROOT?.trim();
  return resolve(root ? resolve(root) : DATA_DIR, "comfyui-config.json");
}

function detectDefaultWorkflowsDir(): string {
  const envDir = process.env.YOYO_COMFYUI_WORKFLOWS_DIR?.trim();
  if (envDir) return envDir;
  const known = "K:\\ComfyUi\\ComfyUI\\ComfyUI\\user\\default\\workflows";
  if (existsSync(known)) return known;
  return "";
}

export function normalizeComfyBaseUrl(raw?: string | null): string {
  let candidate = (raw ?? "").trim() || process.env.YOYO_COMFYUI_URL?.trim() || DEFAULT_COMFY_URL;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `http://${candidate}`;
  }
  return candidate.replace(/\/+$/, "");
}

function isLocalOrLanHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h === "::1" || h.endsWith(".local")) return true;
  if (!h.includes(".") && !h.includes(":")) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
    if (a === 127 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (h.includes(":")) {
    return /^(fc|fd)[0-9a-f]{0,2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h);
  }
  return false;
}

export function normalizeWorkflowsDirsInput(raw?: string | null): string {
  if (!raw) return "";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\r\n;]+/)) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.join("\n");
}

export function getWorkflowsDirs(cfg: ComfyUiConfig = readComfyUiConfig()): string[] {
  const normalized = normalizeWorkflowsDirsInput(cfg.workflowsDir);
  return normalized ? normalized.split("\n") : [];
}

export function validateComfyBaseUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const normalized = normalizeComfyBaseUrl(raw);
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return { ok: false, error: "baseUrl 格式无效" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "baseUrl 仅支持 http/https" };
  }
  if (!isLocalOrLanHost(parsed.hostname)) {
    return { ok: false, error: "出于安全限制，ComfyUI 地址仅支持本机或局域网内网地址" };
  }
  return { ok: true, url: normalized };
}

function mergeRecentUrls(existing: string[], candidate?: string): string[] {
  const out: string[] = [];
  const push = (u: string) => {
    const norm = normalizeComfyBaseUrl(u);
    if (norm && !out.includes(norm)) out.push(norm);
  };
  if (candidate) push(candidate);
  for (const u of existing) push(u);
  return out.slice(0, 5);
}

export function readComfyUiConfig(): ComfyUiConfig {
  const defaultBaseUrl = normalizeComfyBaseUrl();
  const fallback: ComfyUiConfig = {
    enabled: true,
    baseUrl: defaultBaseUrl,
    workflowsDir: detectDefaultWorkflowsDir(),
    defaultImageWorkflowId: null,
    defaultVideoWorkflowId: null,
    nodeEngines: {},
    recentUrls: [],
  };
  try {
    const raw = JSON.parse(readFileSync(comfyConfigPath(), "utf8")) as Partial<ComfyUiConfig>;
    if (!raw || typeof raw !== "object") return fallback;
    const nodeEngines: Record<string, NodeGenEngine> = {};
    if (raw.nodeEngines && typeof raw.nodeEngines === "object") {
      for (const [k, v] of Object.entries(raw.nodeEngines)) {
        if (v === "muse" || v === "comfyui" || v === "tela") nodeEngines[k] = v;
      }
    }
    const recentUrls = Array.isArray(raw.recentUrls)
      ? mergeRecentUrls(raw.recentUrls.filter((u): u is string => typeof u === "string" && !!u.trim()))
      : [];
    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
      baseUrl: normalizeComfyBaseUrl(raw.baseUrl),
      workflowsDir:
        typeof raw.workflowsDir === "string"
          ? normalizeWorkflowsDirsInput(raw.workflowsDir)
          : fallback.workflowsDir,
      defaultImageWorkflowId:
        typeof raw.defaultImageWorkflowId === "string" && raw.defaultImageWorkflowId.trim()
          ? raw.defaultImageWorkflowId.trim()
          : null,
      defaultVideoWorkflowId:
        typeof raw.defaultVideoWorkflowId === "string" && raw.defaultVideoWorkflowId.trim()
          ? raw.defaultVideoWorkflowId.trim()
          : null,
      nodeEngines,
      recentUrls,
    };
  } catch {
    return fallback;
  }
}

export function writeComfyUiConfig(patch: Partial<ComfyUiConfig>): ComfyUiConfig {
  const current = readComfyUiConfig();
  const nextBaseUrl =
    patch.baseUrl !== undefined ? normalizeComfyBaseUrl(patch.baseUrl) : current.baseUrl;
  const recentUrls =
    patch.baseUrl !== undefined
      ? mergeRecentUrls(patch.recentUrls ?? current.recentUrls, nextBaseUrl)
      : mergeRecentUrls(patch.recentUrls ?? current.recentUrls);
  const next: ComfyUiConfig = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    baseUrl: nextBaseUrl,
    workflowsDir:
      patch.workflowsDir !== undefined
        ? normalizeWorkflowsDirsInput(patch.workflowsDir)
        : current.workflowsDir,
    defaultImageWorkflowId:
      patch.defaultImageWorkflowId !== undefined
        ? patch.defaultImageWorkflowId || null
        : current.defaultImageWorkflowId,
    defaultVideoWorkflowId:
      patch.defaultVideoWorkflowId !== undefined
        ? patch.defaultVideoWorkflowId || null
        : current.defaultVideoWorkflowId,
    nodeEngines: patch.nodeEngines ?? current.nodeEngines,
    recentUrls,
  };
  if (next.baseUrl !== current.baseUrl) {
    objectInfoCache = { baseUrl: "", data: null, ts: 0 };
    try {
      comfyWs?.close();
    } catch {
      // ignore
    }
    comfyWs = null;
    comfyWsUrl = "";
    promptProgressMap.clear();
  } else if (next.baseUrl !== objectInfoCache.baseUrl) {
    objectInfoCache = { baseUrl: "", data: null, ts: 0 };
  }
  atomicWriteFileSync(comfyConfigPath(), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function getNodeGenEngine(nodeId: string): NodeGenEngine {
  const cfg = readComfyUiConfig();
  const engine = cfg.nodeEngines[nodeId] ?? "muse";
  if (engine === "comfyui" && !cfg.enabled) return "muse";
  return engine;
}

export function setNodeGenEngine(nodeId: string, engine: NodeGenEngine): ComfyUiConfig {
  const cfg = readComfyUiConfig();
  const nodeEngines = { ...cfg.nodeEngines };
  if (engine === "muse") {
    delete nodeEngines[nodeId];
  } else {
    nodeEngines[nodeId] = engine;
  }
  return writeComfyUiConfig({ nodeEngines });
}

export function getComfyBaseUrl(): string {
  const envUrl = process.env.YOYO_COMFYUI_URL?.trim();
  if (envUrl) return normalizeComfyBaseUrl(envUrl);
  return readComfyUiConfig().baseUrl;
}

async function comfyFetch(
  path: string,
  init: RequestInit = {},
  timeoutMs = 15_000,
  overrideBaseUrl?: string,
): Promise<Response> {
  const base = overrideBaseUrl ? normalizeComfyBaseUrl(overrideBaseUrl) : getComfyBaseUrl();
  const url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export type ComfyStatus = {
  ok: boolean;
  baseUrl: string;
  version?: string;
  vramFreeMb?: number;
  vramTotalMb?: number;
  error?: string;
};

export async function testComfyConnection(overrideBaseUrl?: string): Promise<ComfyStatus> {
  const baseUrl = overrideBaseUrl ? normalizeComfyBaseUrl(overrideBaseUrl) : getComfyBaseUrl();
  try {
    const res = await comfyFetch("/system_stats", {}, 4000, baseUrl);
    if (!res.ok) {
      return { ok: false, baseUrl, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as {
      system?: { comfyui_version?: string };
      devices?: Array<{ vram_free?: number; vram_total?: number }>;
    };
    const dev = Array.isArray(data?.devices) ? data.devices[0] : undefined;
    return {
      ok: true,
      baseUrl,
      version: data?.system?.comfyui_version,
      vramFreeMb: dev?.vram_free ? Math.round(dev.vram_free / (1024 * 1024)) : undefined,
      vramTotalMb: dev?.vram_total ? Math.round(dev.vram_total / (1024 * 1024)) : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      baseUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function getComfyObjectInfo(forceRefresh = false): Promise<Record<string, any> | null> {
  const baseUrl = getComfyBaseUrl();
  const now = Date.now();
  if (
    !forceRefresh &&
    objectInfoCache.data &&
    objectInfoCache.baseUrl === baseUrl &&
    now - objectInfoCache.ts < OBJECT_INFO_TTL_MS
  ) {
    return objectInfoCache.data;
  }
  try {
    const res = await comfyFetch("/object_info", {}, 10_000, baseUrl);
    if (!res.ok) return objectInfoCache.data;
    const data = (await res.json()) as Record<string, any>;
    if (data && typeof data === "object") {
      objectInfoCache = { baseUrl, data, ts: now };
      return data;
    }
  } catch {
    // Best-effort: return stale cache if ComfyUI is temporarily unreachable.
  }
  return objectInfoCache.data;
}

export async function uploadComfyFile(
  filePath: string,
  filename?: string,
): Promise<{ name: string; subfolder: string; type: string }> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    throw new Error(`参考文件不存在：${filePath}`);
  }
  const uploadName = filename || `${crypto.randomUUID().slice(0, 8)}_${basename(filePath)}`;
  const form = new FormData();
  form.append("image", file, uploadName);
  form.append("overwrite", "true");
  const res = await comfyFetch("/upload/image", { method: "POST", body: form }, 60_000);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`上传素材到 ComfyUI 失败 (${res.status}): ${text || res.statusText}`);
  }
  const data = (await res.json()) as { name?: string; subfolder?: string; type?: string };
  if (!data?.name) {
    throw new Error("ComfyUI /upload/image 未返回文件名");
  }
  return {
    name: data.name,
    subfolder: data.subfolder ?? "",
    type: data.type ?? "input",
  };
}

export async function queueComfyPrompt(
  prompt: Record<string, any>,
  clientId?: string,
): Promise<{ prompt_id: string; number?: number; node_errors?: Record<string, any> }> {
  ensureComfyWs(getComfyBaseUrl());
  const payload: Record<string, any> = { prompt, client_id: clientId || COMFY_WS_CLIENT_ID };
  const res = await comfyFetch(
    "/prompt",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
    30_000,
  );
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    const err = new Error(
      typeof data?.error === "string"
        ? data.error
        : data?.error?.message || `ComfyUI /prompt 失败 (${res.status})`,
    );
    (err as any).comfyPayload = data;
    throw err;
  }
  if (!data?.prompt_id) {
    const err = new Error("ComfyUI /prompt 未返回 prompt_id");
    (err as any).comfyPayload = data;
    throw err;
  }
  promptProgressMap.set(data.prompt_id, {
    state: "queued",
    value: 0,
    max: 0,
    percent: 0,
    node: null,
  });
  return data as { prompt_id: string; number?: number; node_errors?: Record<string, any> };
}

export async function getComfyHistory(promptId: string): Promise<Record<string, any> | null> {
  const res = await comfyFetch(`/history/${encodeURIComponent(promptId)}`, {}, 10_000);
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as Record<string, any> | null;
  return data && typeof data === "object" ? (data[promptId] ?? null) : null;
}

export async function getComfyQueue(): Promise<{
  queue_running: unknown[];
  queue_pending: unknown[];
} | null> {
  try {
    const res = await comfyFetch("/queue", {}, 5_000);
    if (!res.ok) return null;
    return (await res.json()) as { queue_running: unknown[]; queue_pending: unknown[] };
  } catch {
    return null;
  }
}

export async function viewComfyFile(
  filename: string,
  subfolder = "",
  type = "output",
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const qs = new URLSearchParams({ filename, subfolder, type });
  const res = await comfyFetch(`/view?${qs.toString()}`, {}, 60_000);
  if (!res.ok) {
    throw new Error(`下载 ComfyUI 输出文件失败 (${res.status}): ${filename}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const contentType = res.headers.get("content-type") || "application/octet-stream";
  return { bytes, contentType };
}

export async function interruptComfyPrompt(): Promise<void> {
  await comfyFetch("/interrupt", { method: "POST" }, 5_000).catch(() => {});
}

export async function deleteComfyQueued(promptIds: string[]): Promise<void> {
  if (promptIds.length === 0) return;
  await comfyFetch(
    "/queue",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ delete: promptIds }),
    },
    5_000,
  ).catch(() => {});
}

let prevCpuTimes: { idle: number; total: number } | null = null;

function sampleCpuPercent(): number {
  const list = cpus();
  if (!list.length) return 0;
  let idle = 0;
  let total = 0;
  for (const cpu of list) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  const prev = prevCpuTimes;
  prevCpuTimes = { idle, total };
  if (!prev || total <= prev.total) return 0;
  return Math.max(0, Math.min(100, Math.round((1 - (idle - prev.idle) / (total - prev.total)) * 100)));
}

function getLocalRamPercent(): number {
  const rTotal = totalmem();
  return rTotal > 0 ? Math.round(((rTotal - freemem()) * 100) / rTotal) : 0;
}

export async function getComfySystemStats(): Promise<{
  vramUsedGb: number;
  vramTotalGb: number;
  ramPercent: number;
  cpuPercent: number;
}> {
  const cpuPercent = sampleCpuPercent();
  let vramUsedGb = 0;
  let vramTotalGb = 0;
  let ramPercent = getLocalRamPercent();
  try {
    const res = await comfyFetch("/system_stats", {}, 4_000);
    if (res.ok) {
      const nd = (await res.json()) as {
        devices?: Array<{ vram_total?: number; vram_free?: number }>;
        system?: { ram_total?: number; ram_free?: number };
      };
      const dev = nd?.devices?.[0];
      const sys = nd?.system;
      const vTotal = Number(dev?.vram_total ?? 0);
      const vFree = Number(dev?.vram_free ?? 0);
      const rTotal = Number(sys?.ram_total ?? 0);
      const rFree = Number(sys?.ram_free ?? 0);
      if (vTotal > 0) {
        vramTotalGb = Math.round((vTotal / 1024 ** 3) * 10) / 10;
        vramUsedGb = Math.round((Math.max(0, vTotal - vFree) / 1024 ** 3) * 10) / 10;
      }
      if (rTotal > 0) {
        ramPercent = Math.round(((rTotal - rFree) * 100) / rTotal);
      }
    }
  } catch {
    // ComfyUI offline: keep local RAM & CPU stats
  }
  return { vramUsedGb, vramTotalGb, ramPercent, cpuPercent };
}

export async function freeComfyMemory(): Promise<void> {
  await comfyFetch(
    "/free",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
    },
    10_000,
  ).catch(() => {});
}

export async function handleComfyUi(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;

  if (req.method === "GET" && path === "/comfyui/system-stats") {
    return Response.json(await getComfySystemStats());
  }

  if (req.method === "POST" && path === "/comfyui/free-memory") {
    await freeComfyMemory();
    await new Promise((r) => setTimeout(r, 250));
    const stats = await getComfySystemStats();
    return Response.json({ ok: true, ...stats });
  }

  if (req.method === "GET" && path === "/comfyui/config") {
    const config = readComfyUiConfig();
    const status = await testComfyConnection(config.baseUrl);
    return Response.json({ config, status });
  }

  if (req.method === "POST" && path === "/comfyui/config") {
    const body = (await req.json().catch(() => null)) as Partial<ComfyUiConfig> | null;
    if (!body || typeof body !== "object") {
      return Response.json({ error: "invalid_json" }, { status: 400 });
    }
    if (typeof body.baseUrl === "string" && body.baseUrl.trim()) {
      const check = validateComfyBaseUrl(body.baseUrl);
      if (!check.ok) {
        return Response.json({ error: check.error }, { status: 400 });
      }
      body.baseUrl = check.url;
    }
    const config = writeComfyUiConfig(body);
    const status = await testComfyConnection(config.baseUrl);
    return Response.json({ config, status });
  }

  if (req.method === "POST" && path === "/comfyui/test") {
    const body = (await req.json().catch(() => ({}))) as { baseUrl?: string };
    let targetUrl: string | undefined;
    if (typeof body?.baseUrl === "string" && body.baseUrl.trim()) {
      const check = validateComfyBaseUrl(body.baseUrl);
      if (!check.ok) {
        return Response.json(
          { status: { ok: false, baseUrl: body.baseUrl.trim(), error: check.error } },
          { status: 400 },
        );
      }
      targetUrl = check.url;
    }
    const status = await testComfyConnection(targetUrl);
    return Response.json({ status });
  }

  if (req.method === "POST" && path === "/comfyui/node-engine") {
    const body = (await req.json().catch(() => null)) as {
      nodeId?: string;
      engine?: string;
    } | null;
    if (!body?.nodeId || (body.engine !== "muse" && body.engine !== "comfyui" && body.engine !== "tela")) {
      return Response.json({ error: "invalid_params" }, { status: 400 });
    }
    const config = setNodeGenEngine(body.nodeId, body.engine);
    return Response.json({ config });
  }

  return new Response("not found", { status: 404 });
}

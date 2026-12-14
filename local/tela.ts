// [yoyo-local] Tela-Web HTTP client, configuration, and /tela/* route handler.

import { existsSync, readFileSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";
import { resolve } from "node:path";
import { atomicWriteFileSync } from "./atomic-write";
import {
  freeComfyMemory,
  setNodeGenEngine,
  validateComfyBaseUrl,
} from "./comfyui";
import { DATA_DIR } from "./config";

export type ActiveLocalEngine = "comfyui" | "tela";

export type TelaConfig = {
  activeLocalEngine: ActiveLocalEngine;
  enabled: boolean;
  baseUrl: string;
  defaultImageTemplateId: string | null;
  defaultVideoTemplateId: string | null;
  recentUrls: string[];
};

export type TelaTemplateSummary = {
  id: string;
  name: string;
  scenario: string;
  builtin?: boolean;
  snapshot: {
    scenario?: string;
    engineMode?: string;
    scheduleMode?: string;
    accelMode?: string;
    seedMode?: string;
    loras?: unknown[];
    form?: Record<string, unknown>;
    [key: string]: unknown;
  };
  updatedAt?: number;
};

const DEFAULT_TELA_URL = "http://127.0.0.1:3000";

function telaConfigPath(): string {
  const root = process.env.YOYO_LOCAL_ROOT?.trim();
  return resolve(root ? resolve(root) : DATA_DIR, "tela-config.json");
}

export function normalizeTelaBaseUrl(raw?: string | null): string {
  let candidate =
    (raw ?? "").trim() ||
    process.env.YOYO_TELA_URL?.trim() ||
    DEFAULT_TELA_URL;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `http://${candidate}`;
  }
  return candidate.replace(/\/+$/, "");
}

export function validateTelaBaseUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; error: string } {
  return validateComfyBaseUrl(raw);
}

export function readTelaConfig(): TelaConfig {
  const fallback: TelaConfig = {
    activeLocalEngine: "comfyui",
    enabled: true,
    baseUrl: normalizeTelaBaseUrl(null),
    defaultImageTemplateId: null,
    defaultVideoTemplateId: null,
    recentUrls: [],
  };
  const path = telaConfigPath();
  if (!existsSync(path)) return fallback;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<TelaConfig>;
    const activeLocalEngine: ActiveLocalEngine =
      raw.activeLocalEngine === "tela" ? "tela" : "comfyui";
    const baseUrl = normalizeTelaBaseUrl(raw.baseUrl);
    const recentUrls = Array.isArray(raw.recentUrls)
      ? raw.recentUrls
          .filter((u): u is string => typeof u === "string" && !!u.trim())
          .map((u) => normalizeTelaBaseUrl(u))
          .slice(0, 6)
      : [];
    return {
      activeLocalEngine,
      enabled: raw.enabled !== false,
      baseUrl,
      defaultImageTemplateId:
        typeof raw.defaultImageTemplateId === "string" &&
        raw.defaultImageTemplateId.trim()
          ? raw.defaultImageTemplateId.trim()
          : null,
      defaultVideoTemplateId:
        typeof raw.defaultVideoTemplateId === "string" &&
        raw.defaultVideoTemplateId.trim()
          ? raw.defaultVideoTemplateId.trim()
          : null,
      recentUrls,
    };
  } catch {
    return fallback;
  }
}

export function getActiveLocalEngine(): ActiveLocalEngine {
  return readTelaConfig().activeLocalEngine;
}

export function writeTelaConfig(patch: Partial<TelaConfig>): TelaConfig {
  const cur = readTelaConfig();
  const nextBaseUrl =
    patch.baseUrl !== undefined
      ? normalizeTelaBaseUrl(patch.baseUrl)
      : cur.baseUrl;
  const recentUrls = [
    nextBaseUrl,
    ...cur.recentUrls.filter((u) => u !== nextBaseUrl),
  ].slice(0, 6);
  const next: TelaConfig = {
    activeLocalEngine:
      patch.activeLocalEngine === "tela"
        ? "tela"
        : patch.activeLocalEngine === "comfyui"
          ? "comfyui"
          : cur.activeLocalEngine,
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
    baseUrl: nextBaseUrl,
    defaultImageTemplateId:
      patch.defaultImageTemplateId !== undefined
        ? patch.defaultImageTemplateId || null
        : cur.defaultImageTemplateId,
    defaultVideoTemplateId:
      patch.defaultVideoTemplateId !== undefined
        ? patch.defaultVideoTemplateId || null
        : cur.defaultVideoTemplateId,
    recentUrls,
  };
  atomicWriteFileSync(telaConfigPath(), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function getTelaBaseUrl(): string {
  const envUrl = process.env.YOYO_TELA_URL?.trim();
  if (envUrl) return normalizeTelaBaseUrl(envUrl);
  return readTelaConfig().baseUrl;
}

export async function telaFetch(
  path: string,
  init: RequestInit = {},
  timeoutMs = 15_000,
  overrideBaseUrl?: string,
): Promise<Response> {
  const base = overrideBaseUrl
    ? normalizeTelaBaseUrl(overrideBaseUrl)
    : getTelaBaseUrl();
  const url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export type TelaStatus = {
  ok: boolean;
  baseUrl: string;
  telaInstalled?: boolean;
  residentState?: string;
  residentReady?: boolean;
  vramFreeMb?: number | null;
  vramTotalMb?: number | null;
  error?: string;
};

export async function testTelaConnection(
  overrideBaseUrl?: string,
): Promise<TelaStatus> {
  const baseUrl = overrideBaseUrl
    ? normalizeTelaBaseUrl(overrideBaseUrl)
    : getTelaBaseUrl();
  try {
    const res = await telaFetch("/api/status", {}, 4000, baseUrl);
    if (!res.ok) {
      return { ok: false, baseUrl, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as {
      telaInstalled?: boolean;
      resident?: {
        state?: string;
        ready?: boolean;
        vramFreeMb?: number | null;
        vramTotalMb?: number | null;
      };
    };
    return {
      ok: true,
      baseUrl,
      telaInstalled: data.telaInstalled,
      residentState: data.resident?.state,
      residentReady: data.resident?.ready,
      vramFreeMb: data.resident?.vramFreeMb ?? null,
      vramTotalMb: data.resident?.vramTotalMb ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      baseUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Fetches Tela templates and excludes multi-shot storyboards. */
export async function listTelaTemplates(
  overrideBaseUrl?: string,
): Promise<TelaTemplateSummary[]> {
  const res = await telaFetch("/api/templates", {}, 8000, overrideBaseUrl);
  if (!res.ok) {
    throw new Error(`获取 Tela 模板失败: HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    ok?: boolean;
    templates?: TelaTemplateSummary[];
  };
  const all = Array.isArray(data?.templates) ? data.templates : [];
  return all.filter(
    (t) => t && t.scenario !== "storyboard" && t.snapshot?.scenario !== "storyboard",
  );
}

let prevCpuUsage = process.cpuUsage();
let prevCpuTs = Date.now();

export async function getTelaSystemStats(): Promise<{
  vramUsedGb: number | null;
  vramTotalGb: number | null;
  ramPercent: number;
  cpuPercent: number;
  residentState: string | null;
}> {
  const totalRam = totalmem();
  const ramPercent =
    totalRam > 0 ? Math.round(((totalRam - freemem()) * 100) / totalRam) : 0;
  const now = Date.now();
  const elapsedMs = Math.max(1, now - prevCpuTs);
  const cpuDiff = process.cpuUsage(prevCpuUsage);
  prevCpuUsage = process.cpuUsage();
  prevCpuTs = now;
  const coreCount = Math.max(1, cpus().length);
  const cpuPercent = Math.min(
    100,
    Math.round(
      ((cpuDiff.user + cpuDiff.system) / 1000 / (elapsedMs * coreCount)) * 100,
    ),
  );

  let vramUsedGb: number | null = null;
  let vramTotalGb: number | null = null;
  let residentState: string | null = null;
  try {
    const res = await telaFetch("/api/status", {}, 3000);
    if (res.ok) {
      const data = (await res.json()) as {
        data?: {
          gpu?: {
            vram_free_mb?: number | null;
            vram_total_mb?: number | null;
          };
        };
        resident?: {
          state?: string;
          vramFreeMb?: number | null;
          vramTotalMb?: number | null;
        };
      };
      residentState = data.resident?.state ?? null;
      const freeMb = data.resident?.vramFreeMb ?? data.data?.gpu?.vram_free_mb;
      const totalMb = data.resident?.vramTotalMb ?? data.data?.gpu?.vram_total_mb;
      if (typeof freeMb === "number" && typeof totalMb === "number" && totalMb > 0) {
        vramTotalGb = Number((totalMb / 1024).toFixed(1));
        vramUsedGb = Number(((totalMb - freeMb) / 1024).toFixed(1));
      }
    }
  } catch {
    // ignore unreachable tela-web
  }
  return { vramUsedGb, vramTotalGb, ramPercent, cpuPercent, residentState };
}

export async function freeTelaMemory(): Promise<void> {
  await telaFetch("/api/resident/free", { method: "POST" }, 10_000).catch(
    () => {},
  );
}

export async function handleTela(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;

  if (req.method === "GET" && path === "/tela/system-stats") {
    return Response.json(await getTelaSystemStats());
  }

  if (req.method === "POST" && path === "/tela/resident/free") {
    await freeTelaMemory();
    await new Promise((r) => setTimeout(r, 250));
    const stats = await getTelaSystemStats();
    return Response.json({ ok: true, ...stats });
  }

  if (req.method === "GET" && path === "/tela/config") {
    const config = readTelaConfig();
    const status = await testTelaConnection(config.baseUrl);
    return Response.json({ config, status });
  }

  if (req.method === "POST" && path === "/tela/config") {
    const body = (await req.json().catch(() => null)) as Partial<TelaConfig> | null;
    if (!body || typeof body !== "object") {
      return Response.json({ error: "invalid_json" }, { status: 400 });
    }
    if (typeof body.baseUrl === "string" && body.baseUrl.trim()) {
      const check = validateTelaBaseUrl(body.baseUrl);
      if (!check.ok) {
        return Response.json({ error: check.error }, { status: 400 });
      }
      body.baseUrl = check.url;
    }
    const prevEngine = getActiveLocalEngine();
    const config = writeTelaConfig(body);
    if (body.activeLocalEngine && body.activeLocalEngine !== prevEngine) {
      // Best-effort VRAM release on the previously active local engine.
      if (prevEngine === "comfyui") {
        void freeComfyMemory();
      } else if (prevEngine === "tela") {
        void freeTelaMemory();
      }
    }
    const status = await testTelaConnection(config.baseUrl);
    return Response.json({ config, status });
  }

  if (req.method === "POST" && path === "/tela/test") {
    const body = (await req.json().catch(() => ({}))) as { baseUrl?: string };
    let targetUrl: string | undefined;
    if (typeof body?.baseUrl === "string" && body.baseUrl.trim()) {
      const check = validateTelaBaseUrl(body.baseUrl);
      if (!check.ok) {
        return Response.json(
          { status: { ok: false, baseUrl: body.baseUrl.trim(), error: check.error } },
          { status: 400 },
        );
      }
      targetUrl = check.url;
    }
    const status = await testTelaConnection(targetUrl);
    return Response.json({ status });
  }

  if (req.method === "GET" && path === "/tela/templates") {
    try {
      const templates = await listTelaTemplates();
      return Response.json({ ok: true, templates });
    } catch (err) {
      return Response.json(
        { ok: false, templates: [], error: err instanceof Error ? err.message : String(err) },
        { status: 502 },
      );
    }
  }

  if (req.method === "POST" && path === "/tela/node-engine") {
    const body = (await req.json().catch(() => null)) as {
      nodeId?: string;
      engine?: string;
    } | null;
    if (
      !body?.nodeId ||
      (body.engine !== "muse" && body.engine !== "comfyui" && body.engine !== "tela")
    ) {
      return Response.json({ error: "invalid_params" }, { status: 400 });
    }
    const config = setNodeGenEngine(body.nodeId, body.engine);
    return Response.json({ config });
  }

  return new Response("not found", { status: 404 });
}

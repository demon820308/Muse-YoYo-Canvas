// comfyui-workflows.ts — ComfyUI workflow management, execution, polling, and engine dispatch.
// Ported from ComfyUI-YoYo-Canvas/yoyo/workflows.py & yoyo/actions/workflow.py.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { Contracts } from "@space/privileged";
import { eq } from "drizzle-orm";
import { atomicWriteFileSync } from "../../../local/atomic-write";
import { DATA_DIR } from "../../../local/config";
import {
  deleteComfyQueued,
  getComfyHistory,
  getComfyObjectInfo,
  getComfyProgress,
  getComfyQueue,
  getWorkflowsDirs,
  interruptComfyPrompt,
  queueComfyPrompt,
  readComfyUiConfig,
  uploadComfyFile,
  viewComfyFile,
} from "../../../local/comfyui";
import * as schema from "../schema";
import {
  analyzeWorkflow,
  compileUiToApi,
  isApiPrompt,
  isUiWorkflow,
  PORT_KIND_BY_CLASS,
  type AnalyzedWorkflow,
  type WorkflowOutput,
  type WorkflowPort,
} from "./comfyui-compiler";
import { okResponse, type Db, type NodeRow } from "./contracts";
import {
  buildVideoRelayPrompt,
  parseVideoRelayConfig,
  resolveUsableFile,
} from "./tool-dispatch";
import { collectInputs, buildGenerationContext, type GenResource } from "./generation-context";
import {
  attachResultNode,
  getNodeRow,
  getProjectRow,
  landMediaResult,
  markFailed,
  markWorking,
  recordMediaAsset,
} from "./graph-helpers";
import { expandHome } from "./project-dirs";
import { ensurePoster, ensureProxy } from "./queue-sweep";

export type WorkflowRecord = {
  id: string;
  name: string;
  source: "local" | "saved";
  relPath?: string;
  ui: Record<string, any> | null;
  api: Record<string, any>;
  ports: WorkflowPort[];
  outputs: WorkflowOutput[];
  warnings: string[];
  hasMarkers: boolean;
  updatedAt: number;
};

export type WorkflowSummary = Omit<WorkflowRecord, "ui" | "api">;

const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".mkv", ".avi", ".gif"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".ogg", ".flac", ".m4a", ".aac"]);

const activePolls = new Map<string, AbortController>();
const localAnalysisCache = new Map<
  string,
  { mtimeMs: number; size: number; record: WorkflowRecord }
>();

function savedWorkflowsDir(): string {
  const root = process.env.YOYO_LOCAL_ROOT?.trim();
  const dir = resolve(root ? resolve(root) : DATA_DIR, "comfyui-workflows");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function walkJsonFiles(dir: string, rootDir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsonFiles(full, rootDir, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
      out.push(relative(rootDir, full).replace(/\\/g, "/"));
    }
  }
  return out;
}

async function analyzeLocalFile(
  fullPath: string,
  relPath: string,
  objInfo: Record<string, any>,
): Promise<WorkflowRecord | null> {
  try {
    const st = statSync(fullPath);
    const cached = localAnalysisCache.get(fullPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.record;
    }
    const raw = JSON.parse(readFileSync(fullPath, "utf8")) as Record<string, any>;
    const analyzed: AnalyzedWorkflow = await analyzeWorkflow(raw, objInfo);
    const wfId = `local:${relPath}`;
    const displayName = relPath.toLowerCase().endsWith(".json")
      ? relPath.slice(0, -5)
      : relPath;
    const record: WorkflowRecord = {
      id: wfId,
      name: displayName,
      source: "local",
      relPath,
      ui: isUiWorkflow(raw) ? raw : null,
      api: analyzed.api,
      ports: analyzed.ports,
      outputs: analyzed.outputs,
      warnings: analyzed.warnings,
      hasMarkers: analyzed.hasMarkers,
      updatedAt: Math.round(st.mtimeMs),
    };
    localAnalysisCache.set(fullPath, { mtimeMs: st.mtimeMs, size: st.size, record });
    return record;
  } catch {
    return null;
  }
}

export function summaryOf(record: WorkflowRecord): WorkflowSummary {
  return {
    id: record.id,
    name: record.name,
    source: record.source,
    relPath: record.relPath,
    ports: record.ports,
    outputs: record.outputs,
    warnings: record.warnings,
    hasMarkers: record.hasMarkers,
    updatedAt: record.updatedAt,
  };
}

export async function listWorkflowsSummary(): Promise<WorkflowSummary[]> {
  const out: WorkflowSummary[] = [];
  const objInfo = (await getComfyObjectInfo()) ?? {};

  const localDirs = getWorkflowsDirs();
  for (let dirIdx = 0; dirIdx < localDirs.length; dirIdx++) {
    const localDir = localDirs[dirIdx]!;
    if (!existsSync(localDir)) continue;
    const relPaths = walkJsonFiles(localDir, localDir).sort();
    for (const rel of relPaths) {
      const full = join(localDir, rel);
      const idKey = dirIdx === 0 ? rel : `@${dirIdx}/${rel}`;
      const rec = await analyzeLocalFile(full, idKey, objInfo);
      if (rec) out.push(summaryOf(rec));
    }
  }

  const savedDir = savedWorkflowsDir();
  for (const fname of readdirSync(savedDir).sort()) {
    if (!fname.toLowerCase().endsWith(".json")) continue;
    try {
      const raw = JSON.parse(readFileSync(join(savedDir, fname), "utf8")) as WorkflowRecord;
      if (raw && raw.id && raw.api) {
        out.push(summaryOf(raw));
      }
    } catch {
      // skip corrupted file
    }
  }

  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return out;
}

export async function getWorkflowById(wfId: string): Promise<WorkflowRecord | null> {
  if (wfId.startsWith("local:")) {
    const rawRel = wfId.slice("local:".length);
    const localDirs = getWorkflowsDirs();
    if (localDirs.length === 0) return null;
    const prefixed = /^@(\d+)\/(.+)$/.exec(rawRel);
    const candidates: Array<{ dir: string; rel: string }> = prefixed
      ? (() => {
          const d = localDirs[Number(prefixed[1])];
          return d ? [{ dir: d, rel: prefixed[2]! }] : [];
        })()
      : localDirs.map((dir) => ({ dir, rel: rawRel }));
    const objInfo = (await getComfyObjectInfo()) ?? {};
    for (const { dir, rel } of candidates) {
      const full = resolve(dir, rel);
      const relCheck = relative(resolve(dir), full);
      if (!relCheck.startsWith("..") && existsSync(full)) {
        return analyzeLocalFile(full, rawRel, objInfo);
      }
    }
    return null;
  }
  const safeId = wfId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) return null;
  const path = join(savedWorkflowsDir(), `${safeId}.json`);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as WorkflowRecord;
  } catch {
    return null;
  }
}

export async function importWorkflowRecord(
  name: string,
  rawWorkflow: Record<string, any>,
  apiOverride?: Record<string, any> | null,
): Promise<WorkflowSummary> {
  const objInfo = (await getComfyObjectInfo()) ?? {};
  let analyzed: AnalyzedWorkflow;
  let uiData: Record<string, any> | null = null;

  if (apiOverride && isApiPrompt(apiOverride)) {
    analyzed = await analyzeWorkflow(apiOverride, objInfo);
    if (isUiWorkflow(rawWorkflow)) uiData = rawWorkflow;
  } else {
    if (isUiWorkflow(rawWorkflow)) uiData = rawWorkflow;
    analyzed = await analyzeWorkflow(rawWorkflow, objInfo);
  }

  const id = crypto.randomUUID();
  const record: WorkflowRecord = {
    id,
    name: name.trim() || "未命名工作流",
    source: "saved",
    ui: uiData,
    api: analyzed.api,
    ports: analyzed.ports,
    outputs: analyzed.outputs,
    warnings: analyzed.warnings,
    hasMarkers: analyzed.hasMarkers,
    updatedAt: Date.now(),
  };
  atomicWriteFileSync(join(savedWorkflowsDir(), `${id}.json`), `${JSON.stringify(record, null, 2)}\n`);
  return summaryOf(record);
}

export function deleteWorkflowById(wfId: string): boolean {
  if (wfId.startsWith("local:")) {
    throw new Error("本地 ComfyUI 工作流目录的文件为只读扫描，请在 ComfyUI 中删除");
  }
  const safeId = wfId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) return false;
  const path = join(savedWorkflowsDir(), `${safeId}.json`);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export function formatComfyNodeErrors(payload: Record<string, any> | undefined): string {
  if (!payload || typeof payload !== "object") return "ComfyUI 工作流校验失败";
  const errObj = payload.error;
  const nodeErrors = payload.node_errors;
  const parts: string[] = [];
  if (typeof errObj === "string" && errObj.trim()) {
    parts.push(errObj.trim());
  } else if (errObj && typeof errObj === "object" && typeof errObj.message === "string") {
    parts.push(errObj.message);
  }
  if (nodeErrors && typeof nodeErrors === "object") {
    for (const [nid, info] of Object.entries(nodeErrors)) {
      if (!info || typeof info !== "object") continue;
      const ctype = (info as any).class_type ?? "节点";
      const errs = Array.isArray((info as any).errors) ? (info as any).errors : [];
      for (const e of errs) {
        if (e && typeof e === "object") {
          const msg = e.message || e.details || JSON.stringify(e);
          parts.push(`${ctype} (${nid}): ${msg}`);
        }
      }
    }
  }
  return parts.length > 0 ? parts.join("；") : "ComfyUI 工作流校验失败";
}

/** Resolves active output node IDs, falling back to defaultEnabled when unset (matching UI). */
export function resolveEnabledOutputIds(
  wfOutputs: WorkflowOutput[],
  cfgEnabledOutputs?: unknown,
): Set<string> | null {
  if (Array.isArray(cfgEnabledOutputs)) {
    return new Set(cfgEnabledOutputs.map(String));
  }
  const defaults = wfOutputs
    .filter((o) => o.defaultEnabled !== false)
    .map((o) => String(o.nodeId));
  return defaults.length > 0 ? new Set(defaults) : null;
}

function pruneDisabledOutputs(
  apiGraph: Record<string, any>,
  outputs: WorkflowOutput[],
  enabledOutputIds?: Set<string> | null,
) {
  if (!enabledOutputIds || outputs.length === 0) return;
  for (const o of outputs) {
    if (!enabledOutputIds.has(o.nodeId) && o.nodeId in apiGraph) {
      // Only prune leaf output nodes that no other node depends on
      const isReferenced = Object.values(apiGraph).some(
        (n) =>
          n &&
          typeof n === "object" &&
          Object.values(n.inputs ?? {}).some(
            (v) => Array.isArray(v) && v.length >= 2 && String(v[0]) === o.nodeId,
          ),
      );
      if (!isReferenced) {
        delete apiGraph[o.nodeId];
      }
    }
  }
}

export async function prepareWorkflowExecution(params: {
  workflow: WorkflowRecord;
  bindings: Record<string, string>;
  values: Record<string, any>;
  upstreamById: Map<string, { node: NodeRow; filePath?: string | null; text?: string }>;
  enabledOutputIds?: Set<string> | null;
}): Promise<{ apiGraph: Record<string, any>; effectivePrompt: string }> {
  const { workflow, bindings, values, upstreamById, enabledOutputIds } = params;
  const ports = workflow.ports ?? [];

  const unbypassIds = new Set<string>();
  for (const port of ports) {
    if (!port.bypassed) continue;
    const pkey = port.key || port.name;
    const boundId = bindings[pkey] || bindings[port.name];
    const hasVal = pkey in values || port.name in values;
    if (boundId || hasVal) {
      unbypassIds.add(String(port.nodeId));
    }
  }

  let apiGraph: Record<string, any>;
  if (unbypassIds.size > 0 && workflow.ui) {
    const objInfo = (await getComfyObjectInfo()) ?? {};
    apiGraph = compileUiToApi(workflow.ui, objInfo, unbypassIds).apiPrompt;
  } else {
    apiGraph = structuredClone(workflow.api);
  }

  const isLegacyMarker = Object.values(apiGraph).some(
    (n) => n && typeof n === "object" && String(n.class_type ?? "") in PORT_KIND_BY_CLASS,
  );

  const promptTexts: string[] = [];

  for (const port of ports) {
    const pname = port.name;
    const pkey = port.key || pname;
    const pkind = port.kind;
    const prole = port.role || pkind;
    const targets =
      port.targets?.length > 0
        ? port.targets
        : [
            {
              nodeId: port.nodeId,
              input:
                pkind === "image"
                  ? "image"
                  : pkind === "media"
                    ? "path"
                    : pkind === "text"
                      ? "text"
                      : "value",
            },
          ];

    const boundId = bindings[pkey] || bindings[pname];
    const upstream = boundId ? upstreamById.get(boundId) : undefined;
    const hasDirectVal =
      (pkey in values && values[pkey] !== "" && values[pkey] !== undefined) ||
      (pname in values && values[pname] !== "" && values[pname] !== undefined);
    const directVal = pkey in values ? values[pkey] : values[pname];

    if (pkind === "image" || pkind === "video" || pkind === "audio" || pkind === "media") {
      if (upstream) {
        const fp = upstream.filePath;
        if (!fp || !existsSync(fp)) {
          throw new Error(`端口「${pname}」连接的媒体文件不存在：${fp ?? "(空)"}`);
        }
        let injectedVal: string;
        if (pkind === "media") {
          injectedVal = resolve(fp);
        } else {
          const uploaded = await uploadComfyFile(fp);
          injectedVal = uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name;
        }
        for (const tgt of targets) {
          if (tgt.nodeId in apiGraph) {
            apiGraph[tgt.nodeId].inputs ??= {};
            apiGraph[tgt.nodeId].inputs[tgt.input] = injectedVal;
          }
        }
      } else if (isLegacyMarker) {
        throw new Error(`端口「${pname}」未连接媒体节点或文件不可用`);
      }
    } else if (pkind === "text") {
      let textVal: string;
      if (upstream) {
        textVal = upstream.text ?? (upstream.node.prompt || upstream.node.content || "").trim();
      } else if (hasDirectVal) {
        textVal = String(directVal);
      } else if (isLegacyMarker) {
        if (pname in values) {
          textVal = String(values[pname] ?? "");
        } else if (port.defaultValue !== undefined && port.defaultValue !== null) {
          textVal = String(port.defaultValue);
        } else {
          throw new Error(`端口「${pname}」未连接且未填写文本`);
        }
      } else {
        textVal = String(port.defaultValue ?? "");
      }

      if (upstream || hasDirectVal || isLegacyMarker) {
        for (const tgt of targets) {
          if (!(tgt.nodeId in apiGraph)) continue;
          const nodeInputs = (apiGraph[tgt.nodeId].inputs ??= {});
          if (tgt.jsonPath) {
            let obj: Record<string, any> = {};
            const curRaw = nodeInputs[tgt.input];
            try {
              if (typeof curRaw === "string" && curRaw.trim()) obj = JSON.parse(curRaw);
              else if (curRaw && typeof curRaw === "object") obj = { ...curRaw };
            } catch {
              obj = {};
            }
            obj[tgt.jsonPath] = textVal;
            nodeInputs[tgt.input] = JSON.stringify(obj);
          } else {
            nodeInputs[tgt.input] = textVal;
          }
        }
      }

      if (prole === "prompt" && textVal.trim()) {
        promptTexts.push(textVal.trim());
      }
    } else if (pkind === "select") {
      if (hasDirectVal) {
        const opts = port.options ?? [];
        const selVal =
          typeof directVal === "number"
            ? directVal
            : opts.some((o) => typeof o === "number" && String(o) === String(directVal))
              ? Number(directVal)
              : String(directVal);
        for (const tgt of targets) {
          if (tgt.nodeId in apiGraph) {
            apiGraph[tgt.nodeId].inputs ??= {};
            apiGraph[tgt.nodeId].inputs[tgt.input] = selVal;
          }
        }
      }
    } else if (pkind === "number") {
      let rawV: any = null;
      if (upstream) {
        rawV = (upstream.text ?? upstream.node.prompt ?? upstream.node.content ?? "").trim();
      } else if (hasDirectVal) {
        rawV = directVal;
      } else if (isLegacyMarker) {
        rawV = pname in values ? values[pname] : port.defaultValue;
        if (rawV === undefined || rawV === null || rawV === "") {
          throw new Error(`端口「${pname}」未连接且未填写数值`);
        }
      }

      if (rawV !== null && rawV !== undefined && rawV !== "") {
        const numVal = Number(rawV);
        if (!Number.isFinite(numVal)) {
          throw new Error(`端口「${pname}」数值无效：${rawV}`);
        }
        for (const tgt of targets) {
          if (!(tgt.nodeId in apiGraph)) continue;
          const inpDict = (apiGraph[tgt.nodeId].inputs ??= {});
          const orig = inpDict[tgt.input];
          const isInt =
            (typeof orig === "number" && Number.isInteger(orig)) ||
            ["seed", "steps", "width", "height"].includes(prole);
          inpDict[tgt.input] = isInt ? Math.round(numVal) : numVal;
          if (prole === "seed") {
            delete inpDict[`__yoyo_randomize_${tgt.input}`];
          }
        }
      } else if (prole === "seed" && !isLegacyMarker) {
        const randomSeed = Math.floor(Math.random() * 2147483647) + 1;
        for (const tgt of targets) {
          if (!(tgt.nodeId in apiGraph)) continue;
          const inpDict = (apiGraph[tgt.nodeId].inputs ??= {});
          if (!Array.isArray(inpDict[tgt.input])) {
            inpDict[tgt.input] = randomSeed;
          }
          delete inpDict[`__yoyo_randomize_${tgt.input}`];
        }
      }
    }
  }

  // Apply randomize flags & strip internal __yoyo_* metadata
  for (const nodeDef of Object.values(apiGraph)) {
    if (!nodeDef || typeof nodeDef !== "object" || !nodeDef.inputs) continue;
    const inp = nodeDef.inputs as Record<string, any>;
    for (const rk of Object.keys(inp).filter((k) => k.startsWith("__yoyo_randomize_"))) {
      const realKey = rk.slice("__yoyo_randomize_".length);
      delete inp[rk];
      if (realKey in inp && !Array.isArray(inp[realKey])) {
        inp[realKey] = Math.floor(Math.random() * 2147483647) + 1;
      }
    }
    for (const skey of ["seed", "noise_seed", "seed_1", "种子值"]) {
      if (inp[skey] === "randomize") {
        inp[skey] = Math.floor(Math.random() * 2147483647) + 1;
      }
    }
  }

  pruneDisabledOutputs(apiGraph, workflow.outputs ?? [], enabledOutputIds);
  return { apiGraph, effectivePrompt: promptTexts.join("\n").trim() };
}

export type ComfyOutputItem =
  | { kind: "text"; name: string; text: string }
  | { kind: "image" | "video" | "audio"; name: string; filename: string; subfolder: string; type: string };

function inferMediaKindFromFilename(filename: string, fallback: "image" | "video" | "audio" = "image"): "image" | "video" | "audio" {
  const ext = extname(filename).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return fallback;
}

export function extractHistoryOutputs(
  outputs: Record<string, any>,
  outputMetaById: Map<string, WorkflowOutput>,
  enabledOutputIds?: Set<string> | null,
): ComfyOutputItem[] {
  const allItems: ComfyOutputItem[] = [];
  const filteredItems: ComfyOutputItem[] = [];

  for (const [nid, outVal] of Object.entries(outputs ?? {})) {
    if (!outVal || typeof outVal !== "object") continue;
    const meta = outputMetaById.get(nid);
    const outName = meta?.name ?? "";
    const isEnabled = !enabledOutputIds || enabledOutputIds.has(nid);
    const nodeItems: ComfyOutputItem[] = [];

    let hasYoyoItems = false;
    if (Array.isArray(outVal.yoyo) && outVal.yoyo.length > 0) {
      hasYoyoItems = true;
      for (const item of outVal.yoyo) {
        if (!item || typeof item !== "object") continue;
        const itemName = String(item.name ?? outName ?? "").trim() || outName;
        if (item.kind === "text") {
          const t = String(item.text ?? "");
          if (t.trim()) nodeItems.push({ kind: "text", name: itemName || "文本输出", text: t });
          continue;
        }
        const rawPath = typeof item.path === "string" ? item.path.replace(/\\/g, "/") : "";
        if (!rawPath) continue;
        const marker = rawPath.match(/\/(output|temp)\/(.+)$/i);
        const rel = marker ? marker[2] : rawPath.split("/").pop() || "";
        if (!rel) continue;
        const slashIdx = rel.lastIndexOf("/");
        const filename = slashIdx >= 0 ? rel.slice(slashIdx + 1) : rel;
        const subfolder = slashIdx >= 0 ? rel.slice(0, slashIdx) : "";
        const type = marker && marker[1]?.toLowerCase() === "temp" ? "temp" : "output";
        const fallback =
          item.kind === "video" || item.kind === "audio" || item.kind === "image"
            ? item.kind
            : "image";
        const kind = inferMediaKindFromFilename(filename, fallback);
        nodeItems.push({ kind, name: itemName, filename, subfolder, type });
      }
    }

    if (!hasYoyoItems) {
      for (const fieldKey of ["images", "gifs", "videos"] as const) {
        const entries = outVal[fieldKey];
        if (!Array.isArray(entries)) continue;
        for (const item of entries) {
          if (!item || typeof item !== "object" || !item.filename) continue;
          const filename = String(item.filename);
          const subfolder = String(item.subfolder ?? "");
          const type = String(item.type ?? "output");
          const fallback =
            fieldKey === "videos" || (fieldKey === "gifs" && String(item.format ?? "").includes("video"))
              ? "video"
              : "image";
          const kind = inferMediaKindFromFilename(filename, fallback);
          nodeItems.push({ kind, name: outName, filename, subfolder, type });
        }
      }

      if (Array.isArray(outVal.audio)) {
        for (const item of outVal.audio) {
          if (!item || typeof item !== "object" || !item.filename) continue;
          nodeItems.push({
            kind: "audio",
            name: outName,
            filename: String(item.filename),
            subfolder: String(item.subfolder ?? ""),
            type: String(item.type ?? "output"),
          });
        }
      }

      if (Array.isArray(outVal.text)) {
        for (const t of outVal.text) {
          if (typeof t === "string" && t.trim()) {
            nodeItems.push({ kind: "text", name: outName || "文本输出", text: t });
          }
        }
      }
    }

    allItems.push(...nodeItems);
    if (isEnabled) filteredItems.push(...nodeItems);
  }

  return filteredItems.length > 0 ? filteredItems : allItems;
}

function startComfyPoll(opts: {
  ctx: Ctx;
  db: Db;
  nodeId: string;
  promptId: string;
  workflowName: string;
  effectivePrompt: string;
  outputMetaById: Map<string, WorkflowOutput>;
  enabledOutputIds?: Set<string> | null;
  inPlaceLanding: boolean;
}) {
  const {
    ctx,
    db,
    nodeId,
    promptId,
    workflowName,
    effectivePrompt,
    outputMetaById,
    enabledOutputIds,
    inPlaceLanding,
  } = opts;

  const prev = activePolls.get(nodeId);
  if (prev) prev.abort();
  const ac = new AbortController();
  activePolls.set(nodeId, ac);

  const taskKey = `comfyui:${promptId}`;

  void (async () => {
    try {
      for (let i = 0; i < 3600; i++) {
        if (ac.signal.aborted) return;
        await new Promise((r) => setTimeout(r, 1000));
        if (ac.signal.aborted) return;

        const cur = await getNodeRow(db, nodeId);
        if (!cur || cur.genStatus !== "working" || cur.genTaskId !== taskKey) {
          return;
        }

        let entry: Record<string, any> | null = null;
        try {
          entry = await getComfyHistory(promptId);
        } catch {
          continue;
        }
        if (!entry) continue;

        const statusInfo = entry.status ?? {};
        if (statusInfo.status_str === "error") {
          const msgs = Array.isArray(statusInfo.messages) ? statusInfo.messages : [];
          let errText = "ComfyUI 执行工作流失败";
          for (const m of msgs) {
            if (Array.isArray(m) && m.length >= 2 && m[0] === "execution_error") {
              const d = m[1] && typeof m[1] === "object" ? m[1] : {};
              errText = `${d.node_type ?? "节点"} 出错：${d.exception_message ?? "未知错误"}`;
              break;
            }
          }
          await markFailed(db, nodeId, errText);
          ctx.invalidateQueries();
          return;
        }

        if (!statusInfo.completed) continue;

        const collected = extractHistoryOutputs(
          entry.outputs ?? {},
          outputMetaById,
          enabledOutputIds,
        );
        if (collected.length === 0) {
          await markFailed(db, nodeId, "工作流已完成，但未检测到任何保存或预览输出节点的结果");
          ctx.invalidateQueries();
          return;
        }

        const proj = await getProjectRow(db, cur.projectId);
        if (!proj) {
          await markFailed(db, nodeId, "项目不存在");
          ctx.invalidateQueries();
          return;
        }
        const projDir = expandHome(proj.workspaceDir);
        mkdirSync(projDir, { recursive: true });

        let landedCount = 0;
        let lastErr: string | null = null;

        for (let idx = 0; idx < collected.length; idx++) {
          const item = collected[idx];
          if (!item) continue;
          const titleStr =
            item.name && item.name !== workflowName
              ? `${workflowName} · ${item.name}`
              : workflowName;

          if (item.kind === "text") {
            const freshNode = await getNodeRow(db, nodeId);
            if (!freshNode) break;
            await attachResultNode(db, freshNode, {
              type: "text",
              title: titleStr,
              content: item.text,
              prompt: item.text,
              mediaBlobKey: null,
              mimeType: null,
              filePath: null,
            });
            landedCount++;
            continue;
          }

          try {
            const { bytes, contentType } = await viewComfyFile(
              item.filename,
              item.subfolder,
              item.type,
            );
            const ext = extname(item.filename) || (item.kind === "video" ? ".mp4" : item.kind === "audio" ? ".mp3" : ".png");
            const destPath = join(projDir, `wf_${nodeId.slice(0, 8)}_${Date.now()}_${idx}${ext}`);
            await Bun.write(destPath, bytes);

            const blobKey = `comfyui/${nodeId}/${crypto.randomUUID()}${ext}`;
            await ctx.blobs.put(blobKey, bytes, { contentType });

            let genSize: string | null = null;
            let durationSeconds: number | null = null;
            try {
              const probe = await ctx.executePrivileged(Contracts.probeMediaFile, {
                path: destPath,
              });
              if (probe?.width && probe?.height) {
                genSize = `${probe.width}x${probe.height}`;
              }
              if (typeof probe?.durationSeconds === "number") {
                durationSeconds = probe.durationSeconds;
              }
            } catch {
              // ignore probe error
            }

            const freshNode = await getNodeRow(db, nodeId);
            if (!freshNode) break;

            const fields = {
              type: item.kind,
              title: titleStr,
              content: "",
              prompt: effectivePrompt,
              recordPrompt: effectivePrompt,
              mediaBlobKey: blobKey,
              mimeType: contentType,
              filePath: destPath,
              genSize,
              durationSeconds,
            } as const;

            const landedId =
              inPlaceLanding && idx === 0
                ? await landMediaResult(db, freshNode, fields)
                : await attachResultNode(db, freshNode, fields);

            const landedRow = await getNodeRow(db, landedId);
            if (landedRow) {
              await recordMediaAsset(db, landedRow, {
                title: titleStr,
                prompt: effectivePrompt,
              });
              if (item.kind === "video") {
                await ensurePoster(ctx, db, landedRow).catch(() => {});
                await ensureProxy(ctx, db, landedRow).catch(() => {});
              }
            }
            landedCount++;
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }

        if (landedCount === 0) {
          await markFailed(db, nodeId, lastErr ?? "工作流未产出可用的结果文件");
          ctx.invalidateQueries();
          return;
        }
        ctx.invalidateQueries();
        return;
      }

      await markFailed(db, nodeId, "工作流执行超时（超过 1 小时未完成）");
      ctx.invalidateQueries();
    } catch (err) {
      if (!ac.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        await markFailed(db, nodeId, `工作流轮询异常：${msg}`).catch(() => {});
        ctx.invalidateQueries();
      }
    } finally {
      if (activePolls.get(nodeId) === ac) activePolls.delete(nodeId);
    }
  })();
}

export async function dispatchComfyGenerationForMediaNode(params: {
  ctx: Ctx;
  db: Db;
  node: NodeRow;
  kind: "image" | "video";
  prompt: string;
  refs: GenResource[];
  workflowId?: string | null;
  inPlaceLanding?: boolean;
}): Promise<{ status: "working" | "failed"; error: string | null }> {
  const { ctx, db, node, kind, prompt, refs, workflowId, inPlaceLanding = true } = params;
  const cfg = readComfyUiConfig();
  if (!cfg.enabled) {
    const msg = "ComfyUI 引擎未启用，请先在顶部「ComfyUI」设置中启用";
    await markFailed(db, node.id, msg);
    return { status: "failed", error: msg };
  }

  let wfId =
    workflowId?.trim() ||
    (kind === "video" ? cfg.defaultVideoWorkflowId : cfg.defaultImageWorkflowId);
  if (!wfId) {
    const all = await listWorkflowsSummary();
    const matched = all.find((w) => w.outputs.some((o) => o.kind === kind || o.kind === "any"));
    wfId = matched?.id ?? all[0]?.id ?? null;
  }
  if (!wfId) {
    const msg = `未配置默认${kind === "video" ? "视频" : "生图"} ComfyUI 工作流，请在顶部「ComfyUI」设置中选择或导入工作流`;
    await markFailed(db, node.id, msg);
    return { status: "failed", error: msg };
  }

  const wf = await getWorkflowById(wfId);
  if (!wf) {
    const msg = `ComfyUI 工作流不存在（${wfId}），请在「ComfyUI」设置中重新选择`;
    await markFailed(db, node.id, msg);
    return { status: "failed", error: msg };
  }

  // Auto-bind prompt and reference media ports
  const bindings: Record<string, string> = {};
  const values: Record<string, any> = {};
  const upstreamById = new Map<string, { node: NodeRow; filePath?: string | null; text?: string }>();

  const promptPort =
    wf.ports.find((p) => p.kind === "text" && p.role === "prompt") ??
    wf.ports.find((p) => p.kind === "text");
  if (promptPort) {
    values[promptPort.key || promptPort.name] = prompt;
  }

  const mediaRefs = refs.filter((r) => r.filePath && existsSync(r.filePath));
  const mediaPorts = wf.ports.filter(
    (p) => p.kind === "image" || p.kind === "video" || p.kind === "media",
  );
  for (let i = 0; i < Math.min(mediaRefs.length, mediaPorts.length); i++) {
    const ref = mediaRefs[i];
    const port = mediaPorts[i];
    if (!ref || !port) continue;
    const refRow = await getNodeRow(db, ref.nodeId);
    if (refRow) {
      upstreamById.set(ref.nodeId, { node: refRow, filePath: ref.filePath });
      bindings[port.key || port.name] = ref.nodeId;
    }
  }

  try {
    const { apiGraph } = await prepareWorkflowExecution({
      workflow: wf,
      bindings,
      values,
      upstreamById,
    });
    const queued = await queueComfyPrompt(apiGraph);
    const promptId = queued.prompt_id;
    await db
      .update(schema.canvasNodes)
      .set({
        genTaskId: `comfyui:${promptId}`,
        genStatus: "working",
        genStartedAt: new Date(),
        status: "loading",
        updatedAt: new Date(),
      })
      .where(eq(schema.canvasNodes.id, node.id));

    const outputMetaById = new Map(wf.outputs.map((o) => [o.nodeId, o]));
    startComfyPoll({
      ctx,
      db,
      nodeId: node.id,
      promptId,
      workflowName: wf.name,
      effectivePrompt: prompt,
      outputMetaById,
      inPlaceLanding,
    });
    return { status: "working", error: null };
  } catch (err) {
    const comfyPayload = (err as any)?.comfyPayload;
    const msg = comfyPayload
      ? formatComfyNodeErrors(comfyPayload)
      : err instanceof Error
        ? err.message
        : String(err);
    await markFailed(db, node.id, msg);
    return { status: "failed", error: msg };
  }
}

export async function stopComfyNodeTask(node: NodeRow): Promise<boolean> {
  const ac = activePolls.get(node.id);
  if (ac) {
    ac.abort();
    activePolls.delete(node.id);
  }
  if (!node.genTaskId?.startsWith("comfyui:")) return false;
  const promptId = node.genTaskId.slice("comfyui:".length);
  await deleteComfyQueued([promptId]);
  const q = await getComfyQueue();
  const isRunning = Boolean(
    q?.queue_running?.some((item) => Array.isArray(item) && item[1] === promptId),
  );
  if (isRunning) {
    await interruptComfyPrompt();
  }
  return true;
}

export async function resolveBootWorkflowPrompt(
  db: Db,
  wf: WorkflowRecord,
  cfg: { bindings?: Record<string, string>; values?: Record<string, any> },
): Promise<string> {
  const bindings = cfg.bindings ?? {};
  const values = cfg.values ?? {};
  const promptTexts: string[] = [];
  for (const port of wf.ports ?? []) {
    const prole = port.role || port.kind;
    if (port.kind !== "text" || prole !== "prompt") continue;
    const pname = port.name;
    const pkey = port.key || pname;
    const boundId = bindings[pkey] || bindings[pname];
    let textVal = "";
    if (boundId) {
      const u = await getNodeRow(db, boundId);
      if (u) {
        const raw = (u.prompt || u.content || "").trim();
        if (u.type === "text" || u.type === "config" || u.type === "prompt-reverse") {
          textVal = (await buildGenerationContext(db, u, raw)).prompt;
        } else {
          textVal = raw;
        }
      }
    } else if (pkey in values && values[pkey] !== "" && values[pkey] !== undefined) {
      textVal = String(values[pkey]);
    } else if (pname in values && values[pname] !== "" && values[pname] !== undefined) {
      textVal = String(values[pname]);
    } else if (port.defaultValue !== undefined && port.defaultValue !== null) {
      textVal = String(port.defaultValue);
    }
    if (textVal.trim()) promptTexts.push(textVal.trim());
  }
  return promptTexts.join("\n").trim();
}

export async function recoverComfyWorkflowsOnBoot(ctx: Ctx, db: Db): Promise<void> {
  const workingRows = await db
    .select()
    .from(schema.canvasNodes)
    .where(eq(schema.canvasNodes.genStatus, "working"));

  for (const node of workingRows) {
    if (!node.genTaskId?.startsWith("comfyui:")) continue;
    const promptId = node.genTaskId.slice("comfyui:".length);
    if (!promptId) continue;
    let wfName = node.title || "ComfyUI";
    const outputMetaById = new Map<string, WorkflowOutput>();
    let enabledOutputIds: Set<string> | null = null;
    // Workflow nodes store JSON config in `content`, never a prompt.
    let effectivePrompt =
      node.type === "workflow"
        ? (node.prompt || "").trim()
        : (node.prompt || node.content || "").trim();
    if (node.type === "workflow") {
      try {
        const cfg = JSON.parse(node.content || "{}") as {
          workflowId?: string;
          bindings?: Record<string, string>;
          values?: Record<string, any>;
          enabledOutputs?: unknown;
        };
        if (cfg.workflowId) {
          const wf = await getWorkflowById(cfg.workflowId);
          if (wf) {
            wfName = wf.name;
            for (const o of wf.outputs) outputMetaById.set(o.nodeId, o);
            enabledOutputIds = resolveEnabledOutputIds(wf.outputs ?? [], cfg.enabledOutputs);
            if (!effectivePrompt) {
              effectivePrompt = await resolveBootWorkflowPrompt(db, wf, cfg);
            }
          }
        }
      } catch {
        // ignore
      }
    }
    startComfyPoll({
      ctx,
      db,
      nodeId: node.id,
      promptId,
      workflowName: wfName,
      effectivePrompt,
      outputMetaById,
      enabledOutputIds,
      inPlaceLanding: node.type !== "workflow",
    });
  }
}

const workflowPortSchema = z.object({
  key: z.string(),
  name: z.string(),
  kind: z.enum(["image", "video", "audio", "media", "text", "number", "select"]),
  role: z.string(),
  nodeId: z.string(),
  targets: z.array(
    z.object({
      nodeId: z.string(),
      input: z.string(),
      jsonPath: z.string().optional(),
    }),
  ),
  defaultValue: z.any().optional(),
  optional: z.boolean().optional(),
  bypassed: z.boolean().optional(),
  missingFile: z.boolean().optional(),
  advanced: z.boolean().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().optional(),
  unit: z.string().optional(),
  options: z.array(z.any()).optional(),
});

const workflowOutputSchema = z.object({
  nodeId: z.string(),
  name: z.string(),
  classType: z.string(),
  kind: z.string(),
  isSaveNode: z.boolean(),
  defaultEnabled: z.boolean(),
});

const workflowSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.enum(["local", "saved"]),
  relPath: z.string().optional(),
  ports: z.array(workflowPortSchema),
  outputs: z.array(workflowOutputSchema),
  warnings: z.array(z.string()),
  hasMarkers: z.boolean(),
  updatedAt: z.number(),
});

export const WorkflowActions = {
  listWorkflows: defineAction({
    description: "Lists available ComfyUI workflows (local scanned + imported).",
    request: z.object({}).optional(),
    response: z.object({ workflows: z.array(workflowSummarySchema) }),
    async handler() {
      return { workflows: await listWorkflowsSummary() };
    },
  }),

  importWorkflow: defineAction({
    description: "Imports a ComfyUI workflow JSON (UI or API format).",
    request: z.object({
      name: z.string().min(1),
      workflow: z.record(z.string(), z.any()),
      api: z.record(z.string(), z.any()).optional(),
    }),
    response: z.object({ workflow: workflowSummarySchema }),
    async handler(_ctx, args) {
      const summary = await importWorkflowRecord(args.name, args.workflow, args.api);
      return { workflow: summary };
    },
  }),

  deleteWorkflow: defineAction({
    description: "Deletes an imported ComfyUI workflow.",
    request: z.object({ workflowId: z.string().min(1) }),
    response: okResponse,
    async handler(_ctx, args) {
      deleteWorkflowById(args.workflowId);
      return { ok: true as const };
    },
  }),

  runWorkflowNode: defineAction({
    description: "Executes a ComfyUI workflow node on the local ComfyUI server.",
    request: z.object({
      projectId: z.string(),
      nodeId: z.string(),
    }),
    response: z.object({
      status: z.enum(["working", "failed"]),
      promptId: z.string().optional(),
      error: z.string().nullable(),
    }),
    privileged: [Contracts.probeMediaFile, Contracts.extractFrames, Contracts.mirrorBlobToFile],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNodeRow(db, args.nodeId);
      if (!node || node.projectId !== args.projectId || node.type !== "workflow") {
        return { status: "failed" as const, error: "节点不存在或不是工作流节点" };
      }
      const project = await getProjectRow(db, node.projectId);
      if (!project) {
        return { status: "failed" as const, error: "项目不存在" };
      }

      let cfg: {
        workflowId?: string;
        bindings?: Record<string, string>;
        values?: Record<string, any>;
        enabledOutputs?: string[];
        lastSeeds?: Record<string, number>;
      } = {};
      try {
        cfg = JSON.parse(node.content || "{}");
      } catch {
        cfg = {};
      }
      if (!cfg.workflowId) {
        const msg = "请先在 ComfyUI工作流 节点中选择一个工作流";
        await markFailed(db, node.id, msg);
        return { status: "failed" as const, error: msg };
      }
      const wf = await getWorkflowById(cfg.workflowId);
      if (!wf) {
        const msg = "关联的工作流不存在，可能已被移动或删除";
        await markFailed(db, node.id, msg);
        return { status: "failed" as const, error: msg };
      }

      // Collect upstream connected nodes
      const edges = await db
        .select()
        .from(schema.canvasEdges)
        .where(eq(schema.canvasEdges.toNodeId, node.id));
      const upstreamById = new Map<string, { node: NodeRow; filePath?: string | null; text?: string }>();
      for (const edge of edges) {
        const u = await getNodeRow(db, edge.fromNodeId);
        if (!u) continue;
        if (u.type === "video-relay") {
          const relayInputs = await collectInputs(db, u);
          const vid = relayInputs.find((rn) => rn.type === "video");
          if (!vid) {
            const msg = "视频接力节点需要连入一个视频节点";
            await markFailed(db, node.id, msg);
            return { status: "failed" as const, error: msg };
          }
          const resolved = await resolveUsableFile(ctx, db, project, vid);
          if (!resolved) {
            const msg = "视频接力连入的视频文件不可用";
            await markFailed(db, node.id, msg);
            return { status: "failed" as const, error: msg };
          }
          const relayCfg = parseVideoRelayConfig(u.content);
          const frames = await ctx.executePrivileged(Contracts.extractFrames, {
            input: resolved.filePath,
            outputDir: expandHome(project.workspaceDir),
            baseName: `relay-${u.id.slice(0, 8)}-${Date.now()}`,
            mode: "last",
            firstOffsetSec: 0,
            lastOffsetSec: relayCfg.lastOffsetSec,
            gridCols: 3,
            gridRows: 2,
            gridAuto: false,
          });
          if (!frames.lastPath) {
            const msg = "未能从原视频提取到尾帧";
            await markFailed(db, node.id, msg);
            return { status: "failed" as const, error: msg };
          }
          const textParts = relayInputs
            .filter((rn) => rn.type === "text" || rn.type === "sticky-note" || rn.type === "config")
            .map((rn) => (rn.prompt || rn.content || "").trim())
            .filter(Boolean);
          const ownPrompt = [(u.prompt || relayCfg.legacyPrompt).trim(), ...textParts]
            .filter(Boolean)
            .join("\n");
          const effectiveRelay = buildVideoRelayPrompt(
            ownPrompt,
            vid.prompt || vid.content || "",
            relayCfg.wrapPrompt,
            relayCfg.noDialogue,
          );
          upstreamById.set(u.id, {
            node: u,
            filePath: frames.lastPath,
            text: effectiveRelay,
          });
          continue;
        }
        let textVal: string | undefined;
        if (u.type === "text" || u.type === "config" || u.type === "prompt-reverse") {
          const genCtx = await buildGenerationContext(db, u, (u.prompt || u.content || "").trim());
          textVal = genCtx.prompt;
        }
        upstreamById.set(u.id, { node: u, filePath: u.filePath, text: textVal });
      }

      const enabledOutputIds = resolveEnabledOutputIds(wf.outputs ?? [], cfg.enabledOutputs);

      if (node.genStatus === "working" && node.genTaskId?.startsWith("comfyui:")) {
        await stopComfyNodeTask(node);
      }

      await markWorking(db, node.id, { genKind: "tool" });

      try {
        const { apiGraph, effectivePrompt } = await prepareWorkflowExecution({
          workflow: wf,
          bindings: cfg.bindings ?? {},
          values: cfg.values ?? {},
          upstreamById,
          enabledOutputIds,
        });

        const queued = await queueComfyPrompt(apiGraph);
        const promptId = queued.prompt_id;

        const lastSeeds: Record<string, number> = { ...(cfg.lastSeeds ?? {}) };
        for (const port of wf.ports ?? []) {
          if ((port.role || port.kind) !== "seed") continue;
          const pk = port.key || port.name;
          const tgt = port.targets?.[0] ?? { nodeId: port.nodeId, input: "seed" };
          const val = apiGraph[tgt.nodeId]?.inputs?.[tgt.input];
          if (typeof val === "number" && Number.isFinite(val)) {
            lastSeeds[pk] = val;
          }
        }

        await db
          .update(schema.canvasNodes)
          .set({
            content: JSON.stringify({ ...cfg, lastPromptId: promptId, lastSeeds }),
            genTaskId: `comfyui:${promptId}`,
            genStatus: "working",
            genStartedAt: new Date(),
            status: "loading",
            updatedAt: new Date(),
          })
          .where(eq(schema.canvasNodes.id, node.id));

        const outputMetaById = new Map(wf.outputs.map((o) => [o.nodeId, o]));
        startComfyPoll({
          ctx,
          db,
          nodeId: node.id,
          promptId,
          workflowName: wf.name,
          effectivePrompt,
          outputMetaById,
          enabledOutputIds,
          inPlaceLanding: false,
        });

        ctx.invalidateQueries();
        return { status: "working" as const, promptId, error: null };
      } catch (err) {
        const comfyPayload = (err as any)?.comfyPayload;
        const msg = comfyPayload
          ? formatComfyNodeErrors(comfyPayload)
          : err instanceof Error
            ? err.message
            : String(err);
        await markFailed(db, node.id, msg);
        return { status: "failed" as const, error: msg };
      }
    },
  }),

  getWorkflowProgress: defineAction({
    description: "Gets queue position / execution status for a running ComfyUI workflow node.",
    request: z.object({ nodeId: z.string() }),
    response: z.object({
      state: z.enum(["idle", "queued", "running", "done", "failed"]),
      queuePosition: z.number().nullable(),
      value: z.number(),
      max: z.number(),
      percent: z.number(),
      node: z.string().nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNodeRow(db, args.nodeId);
      const empty = { value: 0, max: 0, percent: 0, node: null as string | null };
      if (!node) return { state: "idle" as const, queuePosition: null, ...empty, error: null };
      if (node.genStatus === "done") return { state: "done" as const, queuePosition: null, ...empty, error: null };
      if (node.genStatus === "failed") {
        return { state: "failed" as const, queuePosition: null, ...empty, error: node.genError ?? null };
      }
      if (node.genStatus !== "working" || !node.genTaskId?.startsWith("comfyui:")) {
        return { state: "idle" as const, queuePosition: null, ...empty, error: null };
      }
      const promptId = node.genTaskId.slice("comfyui:".length);
      const prog = getComfyProgress(promptId);
      const progFields = {
        value: prog?.value ?? 0,
        max: prog?.max ?? 0,
        percent: prog?.percent ?? 0,
        node: prog?.node ?? null,
      };
      if (prog?.state === "running") {
        return { state: "running" as const, queuePosition: 0, ...progFields, error: null };
      }
      const q = await getComfyQueue();
      if (q) {
        if (q.queue_running?.some((item) => Array.isArray(item) && item[1] === promptId)) {
          return { state: "running" as const, queuePosition: 0, ...progFields, error: null };
        }
        const pendingIdx = q.queue_pending?.findIndex(
          (item) => Array.isArray(item) && item[1] === promptId,
        );
        if (pendingIdx !== undefined && pendingIdx >= 0) {
          return { state: "queued" as const, queuePosition: pendingIdx + 1, ...progFields, error: null };
        }
      }
      return { state: "running" as const, queuePosition: null, ...progFields, error: null };
    },
  }),
};

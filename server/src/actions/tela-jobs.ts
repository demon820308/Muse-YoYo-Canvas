// tela-jobs.ts — Tela-Web template execution, polling, media landing, and engine dispatch.

import { existsSync, mkdirSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { Contracts } from "@space/privileged";
import { eq } from "drizzle-orm";
import * as schema from "../schema";
import {
  getTelaBaseUrl,
  listTelaTemplates,
  readTelaConfig,
  telaFetch,
  type TelaTemplateSummary,
} from "../../../local/tela";
import { type Db, type NodeRow } from "./contracts";
import { buildGenerationContext, type GenResource } from "./generation-context";
import {
  attachResultNode,
  getNodeRow,
  getProjectRow,
  landMediaResult,
  markFailed,
  recordMediaAsset,
} from "./graph-helpers";
import { expandHome } from "./project-dirs";
import { ensurePoster, ensureProxy, mirrorNodeMedia } from "./queue-sweep";
import { clampVideoSeconds } from "./ratios";

const activeTelaPolls = new Map<string, AbortController>();

export type TelaProgressSnapshot = {
  state: "queued" | "running";
  progress: number;
  phase: string | null;
  step: number | null;
  totalSteps: number | null;
  secPerStep: number | null;
  vramUsedGb: number | null;
  vramTotalGb: number | null;
  elapsedSec: number | null;
  recentLogs: string[];
};

const telaProgressMap = new Map<string, TelaProgressSnapshot>();

export function getTelaQueueProgress(jobId: string): {
  state: string;
  value: number;
  max: number;
  percent: number;
  node: string | null;
} | null {
  const snap = telaProgressMap.get(jobId);
  if (!snap) return null;
  const hasSteps = snap.step != null && snap.totalSteps != null && snap.totalSteps > 0;
  return {
    state: snap.state,
    value: hasSteps ? snap.step! : snap.progress,
    max: hasSteps ? snap.totalSteps! : 100,
    percent: snap.progress,
    node: snap.phase,
  };
}

/** Maps canvas aspect ratios and optional megapixels to 32-aligned WxH dimensions required by tela. */
export function telaSizeForRatio(
  ratio: string | null | undefined,
  isImage: boolean,
  megapixels?: number | null,
): string {
  const RATIO_NUMS: Record<string, [number, number]> = {
    "16:9": [16, 9],
    "9:16": [9, 16],
    "1:1": [1, 1],
    "4:3": [4, 3],
    "3:4": [3, 4],
    "3:2": [3, 2],
    "2:3": [2, 3],
    "21:9": [21, 9],
  };
  if (typeof megapixels === "number" && Number.isFinite(megapixels) && megapixels > 0) {
    const [rw, rh] = RATIO_NUMS[ratio ?? ""] ?? (isImage ? [1, 1] : [16, 9]);
    const targetPx = megapixels * 1_000_000;
    const w = Math.max(256, Math.round(Math.sqrt(targetPx * (rw / rh)) / 32) * 32);
    const h = Math.max(256, Math.round((w * (rh / rw)) / 32) * 32);
    return `${w}x${h}`;
  }
  switch (ratio) {
    case "16:9":
      return "1280x704";
    case "9:16":
      return "736x1280";
    case "1:1":
      return "1024x1024";
    case "4:3":
      return "1024x768";
    case "3:4":
      return "768x1024";
    case "3:2":
      return "1152x768";
    case "2:3":
      return "768x1152";
    case "21:9":
      return "1344x576";
    default:
      return isImage ? "1024x1024" : "1280x704";
  }
}

/** Converts duration in seconds (24fps) to tela's nearest 17k+5 frame count. */
export function telaFramesForDuration(seconds: number | null | undefined): number {
  const s = clampVideoSeconds(seconds);
  const target = Math.max(22, Math.round(s * 24));
  const k = Math.max(1, Math.round((target - 5) / 17));
  return k * 17 + 5;
}

export function isImageScenario(scenario: string): boolean {
  return scenario === "still" || scenario === "inpaint";
}

async function uploadFileToTela(
  filePath: string,
): Promise<{ path: string; kind: "image" | "video" | "audio" | "file" }> {
  const file = Bun.file(filePath);
  const form = new FormData();
  form.append("file", file, basename(filePath));
  const res = await telaFetch(
    "/api/upload",
    { method: "POST", body: form },
    60_000,
  );
  if (!res.ok) {
    throw new Error(`上传参考素材到 Tela 失败: HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    ok?: boolean;
    files?: Array<{ path: string; kind: "image" | "video" | "audio" | "file" }>;
  };
  const first = data?.files?.[0];
  if (!first?.path) {
    throw new Error("Tela 上传接口未返回文件路径");
  }
  return first;
}

function appendRefPlaceholders(
  prompt: string,
  refs: Array<{ kind: string }>,
): string {
  const tags: string[] = [];
  let picIdx = 0;
  let vidIdx = 0;
  let audIdx = 0;
  for (const r of refs) {
    if (r.kind === "image") {
      picIdx++;
      if (!new RegExp(`<Picture\\s+${picIdx}>`, "i").test(prompt)) {
        tags.push(`<Picture ${picIdx}>`);
      }
    } else if (r.kind === "video") {
      vidIdx++;
      if (!new RegExp(`<Video\\s+${vidIdx}>`, "i").test(prompt)) {
        tags.push(`<Video ${vidIdx}>`);
      }
    } else if (r.kind === "audio") {
      audIdx++;
      if (!new RegExp(`<Audio\\s+${audIdx}>`, "i").test(prompt)) {
        tags.push(`<Audio ${audIdx}>`);
      }
    }
  }
  return tags.length > 0 ? `${prompt.trim()} ${tags.join(" ")}`.trim() : prompt.trim();
}

export function buildTelaJobForm(params: {
  template: TelaTemplateSummary;
  prompt: string;
  ratio?: string | null;
  megapixels?: number | null;
  duration?: number | null;
  steps?: number | null;
  seed?: number | null;
  uploadedRefs: Array<{ kind: "image" | "video" | "audio" | "file"; path: string }>;
}): Record<string, unknown> {
  const { template, prompt, ratio, megapixels, duration, steps, seed, uploadedRefs } = params;
  const snap = template.snapshot ?? {};
  const baseForm =
    snap.form && typeof snap.form === "object"
      ? { ...(snap.form as Record<string, unknown>) }
      : {};
  const scenario = String(template.scenario || snap.scenario || "t2v");
  const isImage = isImageScenario(scenario);

  // Copy top-level snapshot fields (engineMode, scheduleMode, accelMode, seedMode, loras, etc.)
  const topFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(snap)) {
    if (k !== "form" && v !== undefined) {
      topFields[k] = v;
    }
  }

  const form: Record<string, unknown> = {
    ...topFields,
    ...baseForm,
    scenario,
    size: ratio || megapixels
      ? telaSizeForRatio(ratio, isImage, megapixels)
      : (typeof baseForm.size === "string" && baseForm.size) ||
        telaSizeForRatio(null, isImage),
    frames: isImage
      ? 1
      : duration != null
        ? telaFramesForDuration(duration)
        : (typeof baseForm.frames === "number" ? baseForm.frames : telaFramesForDuration(null)),
  };

  // Tela-Web treats top-level snapshot.loras as authoritative over stale form.loras.
  if (Array.isArray(snap.loras)) {
    form.loras = snap.loras.filter(
      (l): l is { file: string } =>
        Boolean(l && typeof l === "object" && (l as { file?: unknown }).file),
    );
  }

  if (typeof steps === "number" && Number.isFinite(steps) && steps > 0) {
    form.steps = Math.round(steps);
  }
  if (typeof seed === "number" && Number.isFinite(seed) && seed >= 0) {
    form.seed = Math.floor(seed);
    form.seedMode = "fixed";
  }

  if (scenario !== "storyboard") {
    delete form.shots;
    delete form.shotsPath;
  }

  if (scenario === "upscale") {
    if (uploadedRefs[0]?.path) {
      form.input = uploadedRefs[0].path;
    }
    if (prompt.trim()) form.prompt = prompt.trim();
  } else if (scenario === "keyframe") {
    const imgs = uploadedRefs.filter((r) => r.kind === "image");
    if (imgs[0]?.path) form.firstFrame = imgs[0].path;
    if (imgs[1]?.path) form.lastFrame = imgs[1].path;
    form.prompt = prompt.trim();
  } else {
    if (uploadedRefs.length > 0) {
      form.refs = uploadedRefs.map((r) => ({ kind: r.kind, path: r.path }));
      form.prompt = appendRefPlaceholders(prompt, uploadedRefs);
    } else {
      delete form.refs;
      form.prompt = prompt.trim();
    }
  }

  return form;
}

type TelaJobStatusResponse = {
  ok?: boolean;
  job?: {
    id: string;
    status: string;
    progress?: number | null;
    phase?: string | null;
    scenario?: string | null;
    elapsedSec?: number | null;
    state?: {
      step?: number;
      totalSteps?: number;
      secPerStep?: number;
      phase?: string;
      vram?: { usedGb?: number; totalGb?: number };
    } | null;
    outputPath?: string | null;
    outputUrl?: string | null;
    errors?: string[];
  };
  logs?: Array<{ text?: string; level?: string } | string>;
};

function extractTelaSnapshot(data: TelaJobStatusResponse | null): TelaProgressSnapshot | null {
  const job = data?.job;
  if (!job) return null;
  const st = job.state ?? {};
  const rawLogs = Array.isArray(data?.logs) ? data!.logs : [];
  const recentLogs = rawLogs
    .slice(-6)
    .map((l) => (typeof l === "string" ? l : l?.text ?? ""))
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    state: job.status === "queued" ? "queued" : "running",
    progress: typeof job.progress === "number" ? Math.round(job.progress) : 0,
    phase: job.phase ?? st.phase ?? null,
    step: typeof st.step === "number" ? st.step : null,
    totalSteps: typeof st.totalSteps === "number" ? st.totalSteps : null,
    secPerStep: typeof st.secPerStep === "number" ? st.secPerStep : null,
    vramUsedGb: typeof st.vram?.usedGb === "number" ? st.vram.usedGb : null,
    vramTotalGb: typeof st.vram?.totalGb === "number" ? st.vram.totalGb : null,
    elapsedSec: typeof job.elapsedSec === "number" ? job.elapsedSec : null,
    recentLogs,
  };
}

function startTelaPoll(params: {
  ctx: Ctx;
  db: Db;
  nodeId: string;
  jobId: string;
  titleLabel: string;
  effectivePrompt: string;
  isImage: boolean;
  inPlaceLanding: boolean;
}): void {
  const {
    ctx,
    db,
    nodeId,
    jobId,
    titleLabel,
    effectivePrompt,
    isImage,
    inPlaceLanding,
  } = params;

  const prev = activeTelaPolls.get(nodeId);
  if (prev) prev.abort();
  const ac = new AbortController();
  activeTelaPolls.set(nodeId, ac);

  void (async () => {
    const deadline = Date.now() + 60 * 60 * 1000;
    try {
      while (!ac.signal.aborted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500));
        if (ac.signal.aborted) return;

        let data: TelaJobStatusResponse | null = null;
        try {
          const res = await telaFetch(
            `/api/jobs/${encodeURIComponent(jobId)}`,
            { signal: ac.signal },
            8000,
          );
          if (res.status === 404) {
            await markFailed(db, nodeId, `Tela 任务不存在或已被清理（${jobId}）`);
            ctx.invalidateQueries();
            return;
          }
          if (res.ok) {
            data = (await res.json()) as TelaJobStatusResponse;
          }
        } catch {
          continue;
        }

        const job = data?.job;
        if (!job) continue;
        const snap = extractTelaSnapshot(data);
        if (snap) telaProgressMap.set(jobId, snap);

        if (job.status === "failed" || job.status === "cancelled" || job.status === "error") {
          const errMsg =
            job.errors?.[0] ||
            (job.status === "cancelled" ? "Tela 任务已取消" : "Tela 生成失败");
          await markFailed(db, nodeId, errMsg);
          ctx.invalidateQueries();
          return;
        }

        if (job.status !== "done") {
          continue;
        }

        if (!job.outputUrl) {
          await markFailed(db, nodeId, "Tela 任务已完成，但未返回成片 URL");
          ctx.invalidateQueries();
          return;
        }

        const freshNode = await getNodeRow(db, nodeId);
        if (!freshNode) return;
        const project = await getProjectRow(db, freshNode.projectId);
        if (!project) return;
        const projDir = expandHome(project.workspaceDir);
        mkdirSync(projDir, { recursive: true });

        const fileRes = await telaFetch(job.outputUrl, {}, 120_000);
        if (!fileRes.ok) {
          await markFailed(db, nodeId, `下载 Tela 成片失败: HTTP ${fileRes.status}`);
          ctx.invalidateQueries();
          return;
        }

        const bytes = new Uint8Array(await fileRes.arrayBuffer());
        const contentType =
          fileRes.headers.get("content-type") ||
          (isImage ? "image/png" : "video/mp4");
        const isVideoOutput =
          contentType.startsWith("video/") || /\.(mp4|mov|webm|mkv)$/i.test(job.outputUrl);
        const mediaKind: "image" | "video" = isVideoOutput ? "video" : "image";
        const ext =
          extname(job.outputUrl.split("?")[0] || "") ||
          (mediaKind === "video" ? ".mp4" : ".png");
        const destPath = join(
          projDir,
          `tela_${nodeId.slice(0, 8)}_${Date.now()}${ext}`,
        );
        await Bun.write(destPath, bytes);

        const blobKey = `tela/${nodeId}/${crypto.randomUUID()}${ext}`;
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

        const fields = {
          type: mediaKind,
          title: titleLabel,
          content: "",
          prompt: effectivePrompt,
          recordPrompt: effectivePrompt,
          mediaBlobKey: blobKey,
          mimeType: contentType,
          filePath: destPath,
          genSize,
          durationSeconds,
        } as const;

        const landedId = inPlaceLanding
          ? await landMediaResult(db, freshNode, fields)
          : await attachResultNode(db, freshNode, fields);

        const landedRow = await getNodeRow(db, landedId);
        if (landedRow) {
          await recordMediaAsset(db, landedRow, {
            title: titleLabel,
            prompt: effectivePrompt,
          });
          if (mediaKind === "video") {
            await ensurePoster(ctx, db, landedRow).catch(() => {});
            await ensureProxy(ctx, db, landedRow).catch(() => {});
          }
        }

        ctx.invalidateQueries();
        return;
      }

      if (!ac.signal.aborted) {
        await markFailed(db, nodeId, "Tela 生成超时（超过 1 小时未完成）");
        ctx.invalidateQueries();
      }
    } catch (err) {
      if (!ac.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        await markFailed(db, nodeId, `Tela 任务轮询异常：${msg}`).catch(() => {});
        ctx.invalidateQueries();
      }
    } finally {
      telaProgressMap.delete(jobId);
      if (activeTelaPolls.get(nodeId) === ac) activeTelaPolls.delete(nodeId);
    }
  })();
}

export async function stopTelaNodeTask(node: NodeRow): Promise<boolean> {
  const ac = activeTelaPolls.get(node.id);
  if (ac) {
    ac.abort();
    activeTelaPolls.delete(node.id);
  }
  if (!node.genTaskId?.startsWith("tela:")) return false;
  const jobId = node.genTaskId.slice("tela:".length);
  await telaFetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: "POST",
  }).catch(() => {});
  return true;
}

export async function dispatchTelaGenerationForMediaNode(params: {
  ctx: Ctx;
  db: Db;
  node: NodeRow;
  kind: "image" | "video";
  prompt: string;
  refs: GenResource[];
  templateId?: string | null;
  ratioOverride?: string | null;
  megapixelsOverride?: number | null;
  durationOverride?: number | null;
  stepsOverride?: number | null;
  seedOverride?: number | null;
  inPlaceLanding?: boolean;
}): Promise<{ status: "working" | "failed"; error: string | null }> {
  const {
    ctx,
    db,
    node,
    kind,
    prompt,
    refs,
    templateId,
    ratioOverride,
    megapixelsOverride,
    durationOverride,
    stepsOverride,
    seedOverride,
    inPlaceLanding = true,
  } = params;
  const cfg = readTelaConfig();
  if (!cfg.enabled) {
    const msg = "Tela 引擎未启用，请先在顶部「Tela」设置中启用";
    await markFailed(db, node.id, msg);
    return { status: "failed", error: msg };
  }

  let templates: TelaTemplateSummary[];
  try {
    templates = await listTelaTemplates();
  } catch (err) {
    const msg = `无法连接 Tela-Web (${getTelaBaseUrl()}): ${err instanceof Error ? err.message : String(err)}`;
    await markFailed(db, node.id, msg);
    return { status: "failed", error: msg };
  }

  const wantedId =
    templateId?.trim() ||
    (kind === "video"
      ? cfg.defaultVideoTemplateId
      : cfg.defaultImageTemplateId);

  let tpl = wantedId ? templates.find((t) => t.id === wantedId) : undefined;
  if (!tpl) {
    tpl = templates.find((t) =>
      kind === "image" ? isImageScenario(t.scenario) : !isImageScenario(t.scenario),
    );
  }
  if (!tpl) {
    const msg = `未找到可用的 Tela ${kind === "video" ? "视频" : "生图"}模板，请在 Tela-Web 中创建或检查设置`;
    await markFailed(db, node.id, msg);
    return { status: "failed", error: msg };
  }

  try {
    const uploadedRefs: Array<{
      kind: "image" | "video" | "audio" | "file";
      path: string;
    }> = [];
    for (const r of refs) {
      if (r.filePath && existsSync(r.filePath)) {
        const up = await uploadFileToTela(r.filePath);
        uploadedRefs.push(up);
      }
    }

    const form = buildTelaJobForm({
      template: tpl,
      prompt,
      ratio: ratioOverride ?? node.genRatio,
      megapixels: megapixelsOverride ?? null,
      duration: durationOverride ?? node.genDuration,
      steps: stepsOverride ?? null,
      seed: seedOverride ?? null,
      uploadedRefs,
    });

    const submitRes = await telaFetch(
      "/api/jobs",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "render", form }),
      },
      15_000,
    );
    const submitData = (await submitRes.json()) as {
      ok?: boolean;
      job?: { id: string };
      errors?: Array<{ msg?: string }>;
      error?: string;
    };
    if (!submitRes.ok || !submitData.ok || !submitData.job?.id) {
      const errMsg =
        submitData.errors?.map((e) => e.msg).filter(Boolean).join("; ") ||
        submitData.error ||
        `HTTP ${submitRes.status}`;
      await markFailed(db, node.id, `Tela 提交任务失败：${errMsg}`);
      return { status: "failed", error: errMsg };
    }

    const jobId = submitData.job.id;
    void telaFetch(`/api/templates/${encodeURIComponent(tpl.id)}/use`, {
      method: "POST",
    }).catch(() => {});

    await db
      .update(schema.canvasNodes)
      .set({
        genTaskId: `tela:${jobId}`,
        genStatus: "working",
        genKind: kind,
        genError: null,
        genStartedAt: new Date(),
        status: "loading",
        updatedAt: new Date(),
      })
      .where(eq(schema.canvasNodes.id, node.id));

    startTelaPoll({
      ctx,
      db,
      nodeId: node.id,
      jobId,
      titleLabel: node.title || tpl.name,
      effectivePrompt: prompt,
      isImage: isImageScenario(tpl.scenario),
      inPlaceLanding,
    });

    return { status: "working", error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await markFailed(db, node.id, `Tela 分发失败：${msg}`);
    return { status: "failed", error: msg };
  }
}

export async function recoverTelaJobsOnBoot(ctx: Ctx, db: Db): Promise<void> {
  const workingRows = await db
    .select()
    .from(schema.canvasNodes)
    .where(eq(schema.canvasNodes.genStatus, "working"));

  for (const node of workingRows) {
    if (!node.genTaskId?.startsWith("tela:")) continue;
    const jobId = node.genTaskId.slice("tela:".length);
    if (!jobId) continue;
    startTelaPoll({
      ctx,
      db,
      nodeId: node.id,
      jobId,
      titleLabel: node.title || "Tela 生成",
      effectivePrompt: (node.prompt || "").trim(),
      isImage: node.genKind === "image",
      inPlaceLanding: node.type !== "tela",
    });
  }
}

export const TelaActions = {
  runTelaNode: defineAction({
    description: "Executes a Tela template node via local Tela-Web server.",
    request: z.object({
      projectId: z.string(),
      nodeId: z.string(),
    }),
    response: z.object({
      status: z.enum(["working", "failed"]),
      jobId: z.string().optional(),
      error: z.string().nullable(),
    }),
    privileged: [Contracts.probeMediaFile, Contracts.mirrorBlobToFile],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNodeRow(db, args.nodeId);
      if (!node || node.projectId !== args.projectId || node.type !== "tela") {
        return { status: "failed" as const, error: "节点不存在或不是 Tela 节点" };
      }

      let cfg: {
        templateId?: string;
        prompt?: string;
        ratio?: string;
        megapixels?: number;
        duration?: number;
        steps?: number;
        seed?: number | null;
      } = {};
      try {
        cfg = JSON.parse(node.content || "{}");
      } catch {
        cfg = {};
      }
      if (!cfg.templateId) {
        const msg = "请先在 Tela 节点中选择一个用户模板";
        await markFailed(db, node.id, msg);
        return { status: "failed" as const, error: msg };
      }

      const rawPrompt = (cfg.prompt ?? node.prompt ?? "").trim();
      const context = await buildGenerationContext(db, node, rawPrompt);
      if (!context.prompt) {
        const msg = "提示词为空：请填写提示词或连入文本节点";
        await markFailed(db, node.id, msg);
        return { status: "failed" as const, error: msg };
      }

      // Sync connected media refs so filePath is ready on disk
      for (const r of context.refs) {
        if (!r.filePath || !existsSync(r.filePath)) {
          const row = await getNodeRow(db, r.nodeId);
          if (row?.mediaBlobKey) {
            await mirrorNodeMedia(ctx, db, row, 1, true).catch(() => {});
            const fresh = await getNodeRow(db, row.id);
            if (fresh?.filePath) r.filePath = fresh.filePath;
          }
        }
      }

      let templates: TelaTemplateSummary[];
      try {
        templates = await listTelaTemplates();
      } catch (err) {
        const msg = `无法连接 Tela-Web：${err instanceof Error ? err.message : String(err)}`;
        await markFailed(db, node.id, msg);
        return { status: "failed" as const, error: msg };
      }
      const tpl = templates.find((t) => t.id === cfg.templateId);
      if (!tpl) {
        const msg = "关联的 Tela 模板不存在，可能已被删除";
        await markFailed(db, node.id, msg);
        return { status: "failed" as const, error: msg };
      }

      const kind = isImageScenario(tpl.scenario) ? "image" : "video";
      const res = await dispatchTelaGenerationForMediaNode({
        ctx,
        db,
        node,
        kind,
        prompt: context.prompt,
        refs: context.refs,
        templateId: tpl.id,
        ratioOverride: cfg.ratio ?? null,
        megapixelsOverride: typeof cfg.megapixels === "number" ? cfg.megapixels : null,
        durationOverride: typeof cfg.duration === "number" ? cfg.duration : null,
        stepsOverride: typeof cfg.steps === "number" ? cfg.steps : null,
        seedOverride: typeof cfg.seed === "number" ? cfg.seed : null,
        inPlaceLanding: false,
      });

      if (res.status === "failed") {
        return { status: "failed" as const, error: res.error };
      }
      const fresh = await getNodeRow(db, node.id);
      const jobId = fresh?.genTaskId?.startsWith("tela:")
        ? fresh.genTaskId.slice("tela:".length)
        : undefined;
      ctx.invalidateQueries();
      return { status: "working" as const, jobId, error: null };
    },
  }),

  getTelaProgress: defineAction({
    description: "Gets progress and detailed metrics for a running Tela job node.",
    request: z.object({ nodeId: z.string() }),
    response: z.object({
      state: z.enum(["idle", "queued", "running", "done", "failed"]),
      progress: z.number(),
      phase: z.string().nullable(),
      step: z.number().nullable(),
      totalSteps: z.number().nullable(),
      secPerStep: z.number().nullable(),
      vramUsedGb: z.number().nullable(),
      vramTotalGb: z.number().nullable(),
      elapsedSec: z.number().nullable(),
      recentLogs: z.array(z.string()),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNodeRow(db, args.nodeId);
      const empty = {
        phase: null,
        step: null,
        totalSteps: null,
        secPerStep: null,
        vramUsedGb: null,
        vramTotalGb: null,
        elapsedSec: null,
        recentLogs: [] as string[],
      };
      if (!node) {
        return { state: "idle" as const, progress: 0, ...empty, error: null };
      }
      if (node.genStatus === "done") {
        return { state: "done" as const, progress: 100, ...empty, error: null };
      }
      if (node.genStatus === "failed") {
        return {
          state: "failed" as const,
          progress: 0,
          ...empty,
          error: node.genError ?? null,
        };
      }
      if (node.genStatus !== "working" || !node.genTaskId?.startsWith("tela:")) {
        return { state: "idle" as const, progress: 0, ...empty, error: null };
      }
      const jobId = node.genTaskId.slice("tela:".length);
      try {
        const res = await telaFetch(`/api/jobs/${encodeURIComponent(jobId)}`, {}, 4000);
        if (res.ok) {
          const data = (await res.json()) as TelaJobStatusResponse;
          const snap = extractTelaSnapshot(data);
          if (snap) {
            telaProgressMap.set(jobId, snap);
            return {
              state: snap.state,
              progress: snap.progress,
              phase: snap.phase,
              step: snap.step,
              totalSteps: snap.totalSteps,
              secPerStep: snap.secPerStep,
              vramUsedGb: snap.vramUsedGb,
              vramTotalGb: snap.vramTotalGb,
              elapsedSec: snap.elapsedSec,
              recentLogs: snap.recentLogs,
              error: null,
            };
          }
        }
      } catch {
        // ignore transient errors
      }
      const cached = telaProgressMap.get(jobId);
      if (cached) {
        return {
          state: cached.state,
          progress: cached.progress,
          phase: cached.phase,
          step: cached.step,
          totalSteps: cached.totalSteps,
          secPerStep: cached.secPerStep,
          vramUsedGb: cached.vramUsedGb,
          vramTotalGb: cached.vramTotalGb,
          elapsedSec: cached.elapsedSec,
          recentLogs: cached.recentLogs,
          error: null,
        };
      }
      return { state: "running" as const, progress: 0, ...empty, error: null };
    },
  }),
};

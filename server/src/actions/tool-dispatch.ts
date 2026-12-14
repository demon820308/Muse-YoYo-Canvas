// tool-dispatch.ts — 工具节点执行：抽帧/提取音频/配乐/逆推四个工具
// 节点的确定性 ffmpeg 流水线与产物落地（attachProducedFile）。
// runToolDispatch 只做分发路由，各工具分支为独立函数（批次 S2 从 generation-dispatch.ts 整段搬移并按分支提取，分支逻辑逐字不变）

import { z, type Ctx } from "@hatch/space-sdk";
import { Contracts } from "@space/privileged";
import { type Db, type NodeRow, type ProjectRow } from "./contracts";
import { buildGenerationContext, collectInputs } from "./generation-context";
import { getNodeRow, getProjectRow, attachResultNode, recordMediaAsset, markFailed } from "./graph-helpers";
import { expandHome, isInProjectDir } from "./project-dirs";
import { ensurePoster, ensureProxy, mirrorNodeMedia } from "./queue-sweep";
import { isBridgeQueuedError, queueNodeForBridge } from "./bridge-jobs";
import {
  dispatchVideoGeneration,
  INFERENCE_TIMEOUT_SECS,
  type GenDispatch,
} from "./generation-dispatch";
import { callAgentLlm } from "../../../local/agent";
import { dispatchComfyGenerationForMediaNode } from "./comfyui-workflows";
import * as schema from "../schema";
import { eq } from "drizzle-orm";

// Tool nodes (runToolNode): deterministic media tools over connected
// inputs, executed through the ffmpeg sidecar — no model generation.
// They share the generation run-state fields wholesale: markWorking
// stamps genStartedAt server-side, success lands through
// attachResultNode (which marks the tool node done), failures land
// through markFailed with a visible reason, and processQueue's orphan
// sweep (recoverStaleWorking) covers tool nodes exactly like
// generation nodes — a tool node stuck in "working" for over 10
// minutes with no background task becomes a retryable failure.

/** Prompt-reverse sends the linked image to vision inference as a
 * downscaled copy when the original is large (long edge capped at
 * 2048px, payload at ~3MB): full-size originals (e.g. a 1920×3416
 * frame grid at 7.4MB) made the platform call fail outright. The
 * canvas file itself is never modified — only the copy sent at
 * click time is shrunk （抽帧产出不压，Wei 2026-11-15 拍板 B 方案
 */
const REVERSE_SEND_MAX_EDGE = 1536;
const REVERSE_SEND_MAX_BYTES = 1 * 1024 * 1024;

/** Reads a produced file from the project directory, stores it as a
 * blob, probes its real size, and attaches it as a result node. */
export async function attachProducedFile(
  ctx: Ctx,
  db: Db,
  source: NodeRow,
  args: {
    filePath: string;
    type: "image" | "video" | "audio";
    title: string;
  },
): Promise<string> {
  const file = await ctx.executePrivileged(Contracts.readMediaFile, {
    path: args.filePath,
  });
  let genSize: string | null = null;
  let durationSeconds: number | null = null;
  try {
    const probe = await ctx.executePrivileged(Contracts.probeMediaFile, {
      path: args.filePath,
    });
    if (probe.width && probe.height) {
      genSize = `${probe.width}x${probe.height}`;
    }
    durationSeconds = probe.durationSeconds;
  } catch {
    // Measurement is best-effort here; the file itself is the result.
  }
  const resultId = crypto.randomUUID();
  const blobKey = `media/${source.projectId}/${resultId}`;
  await ctx.blobs.put(blobKey, Buffer.from(file.dataBase64, "base64"), {
    contentType: file.contentType,
  });
  const landedId = await attachResultNode(db, source, {
    id: resultId,
    type: args.type,
    mediaBlobKey: blobKey,
    mimeType: file.contentType,
    filePath: expandHome(args.filePath),
    genSize,
    durationSeconds,
    title: args.title,
    content: "",
    prompt: "",
  });
  // Produced media enters the asset library under its kind, exactly
  // like generated media does — this is the channel the tool nodes
  // （提取音频 / 视频抽帧 / 视频配乐）and the image editors land
  // through, and it previously skipped the library entirely, which is
  // why extracted audio never showed up under an 音频 group.
  const landedRow = await getNodeRow(db, landedId);
  if (landedRow) {
    await recordMediaAsset(db, landedRow, { title: args.title, prompt: "" });
  }
  if (args.type === "video" && landedRow) {
    // Playback proxy (V1) for produced videos (e.g. 视频配乐 results),
    // best-effort like everywhere else: a failed transcode never
    // fails the tool run, and the queue sweep retries it later.
    try {
      await ensureProxy(ctx, db, landedRow);
    } catch {
      // Proxy is a playback aid, not part of the tool result.
    }
  }
  return landedId;
}

/** An image node whose real file can feed the ffmpeg image tools:
 * has a file, and the file sits inside its project's directory. */
export async function imageSourceFile(
  db: Db,
  nodeId: string,
): Promise<
  | { node: NodeRow; project: ProjectRow; filePath: string }
  | { error: string }
> {
  const node = await getNodeRow(db, nodeId);
  if (!node || node.type !== "image") return { error: "图片节点不存" };
  const project = await getProjectRow(db, node.projectId);
  if (!project) return { error: "项目不存" };
  if (!node.filePath) {
    return {
      error: `图片：${node.title}」还没有文件落盘到项目目录，暂时无法处理（等它落盘完成后重试）`,
    };
  }
  if (!isInProjectDir(project, node.filePath)) {
    return { error: `图片：${node.title}」的文件不在本项目目录内，无法处理` };
  }
  return { node, project, filePath: expandHome(node.filePath) };
}

export async function resolveUsableFile(
  ctx: Ctx,
  db: Db,
  project: ProjectRow,
  row: NodeRow,
): Promise<{ row: NodeRow; filePath: string } | null> {
  let filePath = row.filePath;
  if (filePath && isInProjectDir(project, filePath)) {
    try {
      await ctx.executePrivileged(Contracts.probeMediaFile, {
        path: expandHome(filePath),
      });
      return { row, filePath: expandHome(filePath) };
    } catch {
      // File missing on disk; fall through to re-mirror from blob if possible.
      filePath = null;
    }
  }
  if (!filePath && row.mediaBlobKey) {
    const ok = await mirrorNodeMedia(ctx, db, row, 1, true);
    if (ok) {
      const updated = await getNodeRow(db, row.id);
      if (updated?.filePath && isInProjectDir(project, updated.filePath)) {
        return { row: updated, filePath: expandHome(updated.filePath) };
      }
    }
  }
  return null;
}

/** A video node whose real file can feed ffmpeg tools: mirrors
 * blob-only or missing-on-disk media into the project directory when
 * needed, and verifies the file sits inside its project's directory. */
export async function videoSourceFile(
  ctx: Ctx,
  db: Db,
  nodeId: string,
): Promise<
  | { node: NodeRow; project: ProjectRow; filePath: string }
  | { error: string }
> {
  const node = await getNodeRow(db, nodeId);
  if (!node || node.type !== "video") return { error: "视频节点不存" };
  const project = await getProjectRow(db, node.projectId);
  if (!project) return { error: "项目不存" };
  const resolved = await resolveUsableFile(ctx, db, project, node);
  if (!resolved) {
    if (node.filePath && !isInProjectDir(project, node.filePath)) {
      return { error: `视频：${node.title}」的文件不在本项目目录内，无法处理` };
    }
    return {
      error: `视频：${node.title}」还没有文件落盘到项目目录，暂时无法处理（等它落盘完成后重试）`,
    };
  }
  return {
    node: resolved.row,
    project,
    filePath: resolved.filePath,
  };
}

type ToolFail = { status: "failed"; error: string };

async function toolFail(
  db: Db,
  nodeId: string,
  message: string,
): Promise<ToolFail> {
  await markFailed(db, nodeId, message);
  return { status: "failed", error: message };
}

/** A connected input that can feed a file-based tool: right type, has
 * a file (mirroring blob-only media into the project directory first),
 * and the file sits inside this project's directory. Returns either
 * the row or the precise reason it cannot be used. */
async function usableFileInput(
  ctx: Ctx,
  db: Db,
  project: ProjectRow,
  inputs: NodeRow[],
  want: "video" | "audio",
  toolLabel: string,
): Promise<{ row: NodeRow; filePath: string } | { error: string }> {
  const ofType = inputs.filter((r) => r.type === want);
  const row = ofType[0];
  if (!row) {
    return {
      error: `${toolLabel}需要连入一：${want === "video" ? "视频" : "音频"}节点：请：${want === "video" ? "视频" : "音频"}节点连到此节点左侧端口`,
    };
  }
  const resolved = await resolveUsableFile(ctx, db, project, row);
  if (!resolved) {
    if (row.filePath && !isInProjectDir(project, row.filePath)) {
      return {
        error: `连入：${want === "video" ? "视频" : "音频"}：${row.title}」的文件不在本项目目录内，无法处理`,
      };
    }
    return {
      error: `连入：${want === "video" ? "视频" : "音频"}：${row.title}」还没有文件落盘到项目目录，暂时无法处理（等它落盘完成后重试）`,
    };
  }
  return resolved;
}

/** Per-run tool options, chosen in the node's panel: which frame
 * extraction to run and its grid/offsets, whether composed audio
 * loops, and which prompt-reverse mode to produce. All optional 
 * absent options reproduce the tools' default behavior. */
export type ToolRunOptions = {
  framesAction?: "first" | "last" | "grid";
  grid?: "auto" | "3x2" | "3x3" | "4x3" | "4x4";
  firstOffsetSec?: number;
  lastOffsetSec?: number;
  loopAudio?: boolean;
  reverseMode?: "concise" | "chinese" | "detailed" | "english" | "grid";
  relayAction?: "ai-prompt";
  h3Format?: boolean;
  noDialogue?: boolean;
  videoEngine?: "muse" | "comfyui";
  workflowId?: string;
  llmProfileId?: string;
};

/** 视频抽帧 / 提取音频分支（共用连入视频的定位与校验，再按节点类型分流）。批次 S2 从 runToolDispatch 整段提取，分支逻辑逐字不变。*/
async function runFramesExtractTool(
  ctx: Ctx,
  db: Db,
  node: NodeRow,
  project: ProjectRow,
  inputs: NodeRow[],
  options: ToolRunOptions,
  outDir: string,
  tag: string,
): Promise<GenDispatch> {
  const label = node.type === "video-frames" ? "视频抽帧" : "提取音频";
  const found = await usableFileInput(ctx, db, project, inputs, "video", label);
  if ("error" in found) return toolFail(db, node.id, found.error);
  const video = found.row;
  if (node.type === "video-frames") {
    const gridSpec =
      options.grid === "3x3"
        ? { gridCols: 3, gridRows: 3, gridAuto: false }
        : options.grid === "4x3"
          ? { gridCols: 4, gridRows: 3, gridAuto: false }
          : options.grid === "4x4"
            ? { gridCols: 4, gridRows: 4, gridAuto: false }
            : options.grid === "auto"
              ? { gridCols: 3, gridRows: 2, gridAuto: true }
              : { gridCols: 3, gridRows: 2, gridAuto: false };
    const frames = await ctx.executePrivileged(Contracts.extractFrames, {
      input: found.filePath,
      outputDir: outDir,
      baseName: `frames-${tag}-${Date.now()}`,
      mode: options.framesAction ?? "all",
      firstOffsetSec: options.firstOffsetSec ?? 0,
      lastOffsetSec: options.lastOffsetSec ?? 0.05,
      ...gridSpec,
    });
    const base = video.title || "视频";
    if (frames.firstPath) {
      await attachProducedFile(ctx, db, node, {
        filePath: frames.firstPath,
        type: "image",
        title: `${base} · 首帧`,
      });
    }
    if (frames.lastPath) {
      await attachProducedFile(ctx, db, node, {
        filePath: frames.lastPath,
        type: "image",
        title: `${base} · 尾帧`,
      });
    }
    if (frames.gridPath) {
      await attachProducedFile(ctx, db, node, {
        filePath: frames.gridPath,
        type: "image",
        title:
          options.grid && options.grid !== "3x2"
            ? `${base} · 抽帧表`
            : `${base} · 六宫格`,
      });
    }
    return { status: "done", error: null };
  }
  const extracted = await ctx.executePrivileged(Contracts.extractAudio, {
    input: found.filePath,
    outputDir: outDir,
    fileName: `audio-${tag}-${Date.now()}.mp3`,
  });
  await attachProducedFile(ctx, db, node, {
    filePath: extracted.path,
    type: "audio",
    title: `${video.title || "视频"} · 音频`,
  });
  return { status: "done", error: null };
}

/** 视频配乐分支。批次 S2 从 runToolDispatch 整段提取，分支逻辑逐字不变。*/
async function runVideoComposeTool(
  ctx: Ctx,
  db: Db,
  node: NodeRow,
  project: ProjectRow,
  inputs: NodeRow[],
  options: ToolRunOptions,
  outDir: string,
  tag: string,
): Promise<GenDispatch> {
  const videoFound = await usableFileInput(ctx, db, project, inputs, "video", "视频配乐");
  if ("error" in videoFound) return toolFail(db, node.id, videoFound.error);
  const audioFound = await usableFileInput(ctx, db, project, inputs, "audio", "视频配乐");
  if ("error" in audioFound) return toolFail(db, node.id, audioFound.error);
  const composed = await ctx.executePrivileged(Contracts.composeVideo, {
    videoInput: videoFound.filePath,
    audioInput: audioFound.filePath,
    outputDir: outDir,
    fileName: `composed-${tag}-${Date.now()}.mp4`,
    loopAudio: options.loopAudio ?? true,
  });
  const resultId = await attachProducedFile(ctx, db, node, {
    filePath: composed.path,
    type: "video",
    title: `${videoFound.row.title || "视频"} · 配乐版`,
  });
  // Poster for the composed result (best-effort, like deliveries).
  try {
    const resultRow = await getNodeRow(db, resultId);
    if (resultRow) await ensurePoster(ctx, db, resultRow);
  } catch {
    // Poster is a stand-in still, not part of the tool result.
  }
  return { status: "done", error: null };
}

/** 提示词逆推分支。批次 S2 从 runToolDispatch 整段提取，分支逻辑逐字不变。*/
async function runPromptReverseTool(
  ctx: Ctx,
  db: Db,
  node: NodeRow,
  project: ProjectRow,
  inputs: NodeRow[],
  options: ToolRunOptions,
  outDir: string,
  tag: string,
): Promise<GenDispatch> {
  const images = inputs.filter((r) => r.type === "image" || r.type === "image-mask");
  if (images.length === 0) {
    return toolFail(
      db,
      node.id,
      "提示词逆推需要连入一个图片节点：请把图片节点连到此节点左侧端",
    );
  }
  // In grid mode the contact sheet is the intended input even
  // when a plain image is also connected: prefer an input that
  // is recognisably a frames sheet (its title from the frames
  // tool, or its landed "-grid" file name) over the first image.
  let image = images[0];
  if (options.reverseMode === "grid") {
    const sheet = images.find(
      (r) =>
        r.title.includes("抽帧") ||
        r.title.includes("六宫") ||
        (r.filePath ?? "").includes("-grid"),
    );
    if (sheet) image = sheet;
  }
  if (!image) {
    return toolFail(db, node.id, "提示词逆推需要连入一个图片节");
  }
  // Resolve the image inside the current project directory, re-mirroring
  // from its blob store copy when missing or pointing to an old directory.
  const resolved = await resolveUsableFile(ctx, db, project, image);
  if (!resolved) {
    if (image.filePath && !isInProjectDir(project, image.filePath)) {
      return toolFail(
        db,
        node.id,
        `连入的图片：${image.title}」的文件不在本项目目录内，无法逆推`,
      );
    }
    return toolFail(
      db,
      node.id,
      `连入的图片：${image.title}」还没有文件落盘到项目目录，暂时无法逆推（等它落盘完成后重试）`,
    );
  }
  image = resolved.row;
  let file = await ctx.executePrivileged(Contracts.readMediaFile, {
    path: resolved.filePath,
  });
  // The on-disk file the bytes above came from (changes when the
  // WebP→PNG re-encode below runs); the send-time shrink step
  // reads from this path.
  let sendSourcePath = resolved.filePath;
  // Vision inference only takes PNG/JPEG, but this app's own
  // generated images land as WebP — re-encode those to a PNG copy
  // first (local ffmpeg), so generated pictures can be reversed
  // exactly like uploaded PNG/JPG ones.
  if (file.contentType !== "image/png" && file.contentType !== "image/jpeg") {
    const converted = await ctx.executePrivileged(
      Contracts.convertImageToPng,
      {
        input: resolved.filePath,
        outputDir: outDir,
        fileName: `reverse-${tag}.png`,
      },
    );
    sendSourcePath = converted.path;
    file = await ctx.executePrivileged(Contracts.readMediaFile, {
      path: converted.path,
    });
  }
  if (file.contentType !== "image/png" && file.contentType !== "image/jpeg") {
    return toolFail(
      db,
      node.id,
      `逆推只支持 PNG / JPG 图片，这张是 ${file.contentType}，本地转码后仍无法读取`,
    );
  }
  // Send-time shrink （点击时缩小） vision inference rejects
  // oversized payloads, so an image past the edge/byte caps goes
  // out as a locally downscaled copy; the canvas file itself is
  // never touched. Images already within the caps are sent as-is.
  const probedSend = await ctx.executePrivileged(
    Contracts.probeMediaFile,
    { path: sendSourcePath },
  );
  let sentWidth = probedSend.width;
  let sentHeight = probedSend.height;
  const sendTooBig =
    file.sizeBytes > REVERSE_SEND_MAX_BYTES ||
    (probedSend.width != null &&
      probedSend.height != null &&
      Math.max(probedSend.width, probedSend.height) >
        REVERSE_SEND_MAX_EDGE);
  if (sendTooBig) {
    const shrunk = await ctx.executePrivileged(
      Contracts.shrinkImageForInference,
      {
        input: sendSourcePath,
        outputDir: outDir,
        fileName: `reverse-send-${tag}.jpg`,
        maxEdge: REVERSE_SEND_MAX_EDGE,
        maxBytes: REVERSE_SEND_MAX_BYTES,
      },
    );
    file = await ctx.executePrivileged(Contracts.readMediaFile, {
      path: shrunk.path,
    });
    sendSourcePath = shrunk.path;
    sentWidth = shrunk.width;
    sentHeight = shrunk.height;
  }
  // Past the checks above the payload is PNG or JPEG (the
  // shrink copy is written as one of the two by construction);
  // pin the narrowed type for the inference call.
  const sendMimeType: "image/png" | "image/jpeg" =
    file.contentType === "image/jpeg" ? "image/jpeg" : "image/png";
  // One run produces ONE text node, in the mode picked on the
  // node （简洁提示词 / 中文 prompt / 详细描述 / 英文 prompt /
  // 抽帧表逆推：The grid mode reads a contact sheet cell by
  // cell; the others read a single image.
  const reverseMode = options.reverseMode ?? "concise";
  const REVERSE_MODES = {
    concise: {
      label: "简洁提示词",
      instruction:
        "写一段可以直接用于 AI 生图的简洁提示词：抓住主体、关键外观、场景、构图与风格，简洁有力，一段话即可",
    },
    chinese: {
      label: "中文 prompt",
      instruction:
        "写一段完整、可直接用于 AI 生图的中文提示词：主体与外观、服饰与动作、场景与背景、光线与色彩、镜头与构图、风格与氛围都要覆盖，比简洁版更完整细致，一段话即可",
    },
    detailed: {
      label: "详细描述",
      instruction:
        "完整详细地描述这张图片的内容：主体是什么、外观与服饰细节、动作与表情、场景与背景、光线、色彩、构图、风格与氛围，尽量具体，可以分段",
    },
    english: {
      label: "英文 prompt",
      instruction:
        "Write one English prompt ready for AI image generation: subject and appearance, clothing and action, setting and background, lighting and color, composition and camera, style and mood. A single paragraph.",
    },
    grid: {
      label: "抽帧表逆推",
      instruction:
        "这张图是一张按时间顺序截取的视频抽帧表（多帧拼成的宫格图，从左到右、从上到下）。请先按如下格式逐格写出分镜：\n第N格：画面与主体…｜主体动作…｜镜头…｜光线…\n再写一行「整体运动：…」概括镜头运动与节奏变化；最后写「整合提示词：…」，输出一段可直接用于 AI 生图/生视频的中文提示词（聚焦 1-2 个关键动作，按「谁+动作+幅度+速率+结果」写透，运镜单独一句，不要出现原片/倍速等换算说明）",
    },
  } as const;
  const modeSpec = REVERSE_MODES[reverseMode];
  const llmProfileId = (options.llmProfileId ?? "").trim();
  if (llmProfileId && llmProfileId !== "muse") {
    const text = await callAgentLlm({
      systemPrompt: "你是一位图片分析师，擅长把图片逆推成生图提示词与详细画面描述",
      userText: [`请仔细看这张图片，按下面的要求输出：`, modeSpec.instruction].join("\n"),
      images: [
        {
          label: image.title || "image",
          mimeType: sendMimeType,
          base64: file.dataBase64,
        },
      ],
      profileId: llmProfileId,
      timeoutMs: 180_000,
    });
    await attachResultNode(db, node, {
      type: "text",
      mediaBlobKey: null,
      mimeType: null,
      filePath: null,
      title: `${image.title || "图片"} · ${modeSpec.label}`,
      content: text,
      prompt: text,
    });
    return { status: "done", error: null };
  }

  let result: { text: string };
  try {
    result = await ctx.inference.complete(
      [`请仔细看这张图片，按下面的要求输出：`, modeSpec.instruction].join(
        "\n",
      ),
      {
        schema: z.object({
          text: z.string().min(1).max(12000),
        }),
        system: "你是一位图片分析师，擅长把图片逆推成生图提示词与详细画面描述",
        images: [
          {
            dataBase64: file.dataBase64,
            mimeType: sendMimeType,
            filename: image.title || "image",
          },
        ],
        timeout_secs: INFERENCE_TIMEOUT_SECS,
      },
    );
  } catch (err) {
    // [yoyo-local] 视觉推理在本地转桥队列：发送用的图片文件留在项
    // 目录（sendSourcePath），桥拉取时经 /bridge/files 取走；节点置
    // working + genTaskId 等待文本结果回送
    if (isBridgeQueuedError(err)) {
      await queueNodeForBridge(db, node, {
        kind: "prompt-reverse",
        payload: {
          prompt: [
            `请仔细看这张图片，按下面的要求输出：`,
            modeSpec.instruction,
          ].join("\n"),
          system: "你是一位图片分析师，擅长把图片逆推成生图提示词与详细画面描述",
          imageFilePath: sendSourcePath,
          reverseMode,
          resultTitle: `${image.title || "图片"} · ${modeSpec.label}`,
        },
      });
      return { status: "working", error: null };
    }
    // The platform's failure carries no sub-code; name what was
    // actually sent (post-shrink dimensions + payload size) so
    // the next diagnosis starts from facts, not guesses.
    const base = err instanceof Error ? err.message : String(err);
    const dimsText =
      sentWidth != null && sentHeight != null
        ? `${sentWidth}×${sentHeight}`
        : "尺寸未知";
    const bytesText =
      file.sizeBytes >= 1024 * 1024
        ? `${(file.sizeBytes / (1024 * 1024)).toFixed(1)} MB`
        : `${Math.max(1, Math.round(file.sizeBytes / 1024))} KB`;
    throw new Error(`${base}（本次发送图片 ${dimsText}：${bytesText}）`);
  }
  await attachResultNode(db, node, {
    type: "text",
    mediaBlobKey: null,
    mimeType: null,
    filePath: null,
    title: `${image.title || "图片"} · ${modeSpec.label}`,
    content: result.text,
    prompt: result.text,
  });
  return { status: "done", error: null };
}

const AUDIO_CUE_RE =
  /(?:声音|音色|嗓音|女声|男声|童声|口音|语调|语速|旁白|配音|台词|说话|音乐|配乐|BGM|背景音|环境音|音效|voice|vocal|tone|timbre|accent|music|bgm|sound|audio|sfx|dialogue|narrator)/i;
const VOCAL_CUE_RE =
  /(?:嗓音|女声|男声|童声|口音|语调|语速|旁白|配音|台词|说话|人声|对白|voice|vocal|timbre|accent|dialogue|narrator|speech|spoken)/i;
const NO_DIALOGUE_PRESENT_RE =
  /(?:no\s+dialogue|no\s+speech|no\s+spoken|remain\s+silent|无对白|无人声)/i;
const H3_SOUNDSCAPE_RE =
  /(overall_soundscape:\s*[^\n]*(?:\n(?!(?:integrated_multimodal_description|non_diegetic_music):)[^\n]*)*)/i;
const STRUCTURED_KEY_RE =
  /^(?:[-*•]\s*)?["']?[a-zA-Z][a-zA-Z0-9_-]{1,32}["']?\s*[:=]\s*/;

export function parseVideoRelayConfig(content: string | null | undefined): {
  lastOffsetSec: number;
  wrapPrompt: boolean;
  h3Format: boolean;
  noDialogue: boolean;
  legacyPrompt: string;
} {
  const raw = (content ?? "").trim();
  if (raw.startsWith("{")) {
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      if (obj && typeof obj === "object") {
        const offset = Number(obj.lastOffsetSec ?? 0.05);
        return {
          lastOffsetSec: Number.isFinite(offset) && offset >= 0 ? offset : 0.05,
          wrapPrompt: obj.wrapPrompt !== false,
          h3Format: Boolean(obj.h3Format),
          noDialogue: Boolean(obj.noDialogue),
          legacyPrompt: "",
        };
      }
    } catch {
      // fall through
    }
  }
  return {
    lastOffsetSec: 0.05,
    wrapPrompt: true,
    h3Format: false,
    noDialogue: false,
    legacyPrompt: raw,
  };
}

export function extractAudioCues(
  prevPrompt: string,
  maxLen = 480,
  excludeVocal = false,
): string {
  const raw = prevPrompt.trim();
  if (!raw) return "";
  const parts = raw
    .split(/[\n。；;，]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const picked: string[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    if (!AUDIO_CUE_RE.test(p)) continue;
    if (excludeVocal && VOCAL_CUE_RE.test(p)) continue;
    const cleaned = p
      .replace(STRUCTURED_KEY_RE, "")
      .replace(/^["'`\s]+|["'`\s]+$/g, "");
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      picked.push(cleaned);
    }
  }
  if (picked.length === 0) return "";
  const joiner = /[A-Za-z]/.test(raw) && !/[\u4e00-\u9fff]/.test(raw) ? "; " : "；";
  let out = "";
  for (const seg of picked) {
    const cand = out ? `${out}${joiner}${seg}` : seg;
    if (cand.length <= maxLen) {
      out = cand;
    } else if (!out) {
      out = seg.slice(0, maxLen);
      break;
    } else {
      break;
    }
  }
  return out;
}

export function injectNoDialogue(text: string, isH3 = false): string {
  const base = text.trim();
  if (!base) return "";
  if (NO_DIALOGUE_PRESENT_RE.test(base)) return base;
  if (isH3 || H3_SOUNDSCAPE_RE.test(base)) {
    return base.replace(H3_SOUNDSCAPE_RE, (_m, seg: string) => {
      const trimmed = seg.trimEnd();
      const sep = /[.!?。！？]$/.test(trimmed) ? "" : ".";
      return `${trimmed}${sep} No dialogue, no spoken voice, characters remain silent.`;
    });
  }
  return `${base}, no dialogue, no spoken voice, characters remain silent`;
}

/** Build the continuation prompt for 视频接力, anchoring on the extracted
 * last frame without repeating the previous video's completed actions. */
export function buildVideoRelayPrompt(
  userPrompt: string,
  sourcePrompt = "",
  wrapPrompt = true,
  noDialogue = false,
): string {
  const user = userPrompt.trim();
  const audioCues = extractAudioCues(sourcePrompt, 480, noDialogue);
  if (!wrapPrompt && user) {
    const isH3 = H3_SOUNDSCAPE_RE.test(user);
    return noDialogue ? injectNoDialogue(user, isH3) : user;
  }
  const audioSuffix = audioCues ? `；保持声音、音色与背景音乐/音效风格一致（${audioCues}）` : "";
  const silentSuffix = noDialogue ? "；所有角色保持沉默，无人物对白或人声" : "";
  if (user) {
    return `紧接参考图（原视频尾帧）画面自然续接：${user}。保持人物外观、画风、光影与场景连贯一致${audioSuffix}${silentSuffix}。`;
  }
  return `紧接参考图（原视频尾帧）的画面构图、人物外观、光影色调与场景，顺畅自然地延续当前状态并继续演绎后续细微动作与镜头运动，保持画面连贯、节奏自然，不要重复前段已完成的动作，也不要突兀跳切${audioSuffix}${silentSuffix}。`;
}

async function collectVideoSourcePrompt(db: Db, video: NodeRow): Promise<string> {
  const direct = (video.prompt || "").trim();
  if (direct) return direct;
  const ups = await collectInputs(db, video);
  const parts: string[] = [];
  for (const u of ups) {
    if (u.type === "text" || u.type === "sticky-note" || u.type === "config") {
      const txt = (u.prompt || u.content || "").trim();
      if (txt) parts.push(txt);
    }
  }
  return parts.join("\n").trim();
}

/** 视频接力分支：支持 AI 看尾帧续写提示词（relayAction="ai-prompt"）或抽取尾帧走 Muse 视频生成。*/
async function runVideoRelayTool(
  ctx: Ctx,
  db: Db,
  node: NodeRow,
  project: ProjectRow,
  inputs: NodeRow[],
  options: ToolRunOptions,
  outDir: string,
  tag: string,
): Promise<GenDispatch> {
  const found = await usableFileInput(ctx, db, project, inputs, "video", "视频接力");
  if ("error" in found) return toolFail(db, node.id, found.error);
  const video = found.row;
  const relayCfg = parseVideoRelayConfig(node.content);
  const lastOffset = options.lastOffsetSec ?? relayCfg.lastOffsetSec;
  const frames = await ctx.executePrivileged(Contracts.extractFrames, {
    input: found.filePath,
    outputDir: outDir,
    baseName: `relay-${tag}-${Date.now()}`,
    mode: "last",
    firstOffsetSec: 0,
    lastOffsetSec: lastOffset,
    gridCols: 3,
    gridRows: 2,
    gridAuto: false,
  });
  if (!frames.lastPath) {
    return toolFail(db, node.id, "未能从原视频提取到尾帧");
  }

  const textParts = inputs
    .filter((rn) => rn.type === "text" || rn.type === "sticky-note" || rn.type === "config")
    .map((rn) => (rn.prompt || rn.content || "").trim())
    .filter(Boolean);
  const ownPrompt = [(node.prompt || relayCfg.legacyPrompt).trim(), ...textParts]
    .filter(Boolean)
    .join("\n");

  const prevPrompt = await collectVideoSourcePrompt(db, video);

  if (options.relayAction === "ai-prompt") {
    const h3Format = options.h3Format ?? relayCfg.h3Format;
    const noDialogue = options.noDialogue ?? relayCfg.noDialogue;
    const silentRule = h3Format
      ? noDialogue
        ? "所有角色全程保持沉默，严禁编写任何人物对白、旁白或人声，并在 overall_soundscape 中明确写明无对白（No dialogue, no spoken voice）；"
        : ""
      : noDialogue
        ? "所有角色全程保持沉默，严禁编写任何人物对白、旁白、张嘴说话或人声描述；"
        : "仅当前段明确包含台词、旁白或背景音乐时才延续对应声音，否则不要强行加入人声说话；";
    const sysPrompt = h3Format
      ? `你是严格遵循 MiniMax H3 提示词规范的 AI 视频续写专家。请仔细观察提供的原视频尾帧图片（作为下一段 I2VA 视频的首帧参考），结合前段视频提示词与用户续接方向，严格按照 Active Skill Packs 中 minimax-h3 的 I2VA 格式编写下一段续接提示词。要求：包含首帧对齐指令与 integrated_multimodal_description、overall_soundscape、non_diegetic_music 三个字段（英文描述，保留原语言台词/歌词）；${silentRule}紧接尾帧当前姿态、光影、人物外观与场景继续推进后续动作与运镜，不要重复前段已完成的动作；只输出最终 H3 提示词正文，不要任何解释或多余寒暄。`
      : `你是专业的 AI 视频续写提示词专家。请仔细观察提供的原视频尾帧图片，结合前段视频提示词与用户续接方向，编写一段可直接用于图生视频（I2V）模型的下一段续接提示词。要求：紧接尾帧画面当前姿态、光影、人物外观与场景继续推进后续动作与运镜；不要重复前段已经完成的动作；${silentRule}只输出最终提示词正文，不要任何解释或多余寒暄。`;
    const parts = ["请根据这张原视频尾帧编写下一段视频的续接提示词。"];
    if (prevPrompt) parts.push(`前段视频提示词：\n${prevPrompt}`);
    if (ownPrompt) parts.push(`用户续接方向 / 参考文本：\n${ownPrompt}`);
    const userText = parts.join("\n\n");
    const llmProfileId = (options.llmProfileId ?? "").trim();

    if (llmProfileId === "muse") {
      await queueNodeForBridge(db, node, {
        kind: "prompt-reverse",
        payload: {
          prompt: userText,
          system: sysPrompt,
          imageFilePath: frames.lastPath,
          fillNodePrompt: true,
        },
      });
      return { status: "working", error: null };
    }

    const imgFile = await ctx.executePrivileged(Contracts.readMediaFile, {
      path: frames.lastPath,
    });
    const llmText = await callAgentLlm({
      systemPrompt: sysPrompt,
      userText,
      images: [
        {
          label: `${video.title || "原视频"} · 尾帧`,
          mimeType: imgFile.contentType,
          base64: imgFile.dataBase64,
        },
      ],
      profileId: llmProfileId || null,
      skillNames: h3Format ? ["minimax-h3"] : [],
      timeoutMs: 180_000,
    });
    const nextCfg = { ...relayCfg, wrapPrompt: false };
    await db
      .update(schema.canvasNodes)
      .set({
        prompt: llmText,
        content: JSON.stringify(nextCfg),
        status: "success",
        genStatus: "done",
        genError: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.canvasNodes.id, node.id));
    return { status: "done", error: null };
  }

  const context = await buildGenerationContext(db, node, ownPrompt);
  const relayPrompt = buildVideoRelayPrompt(
    context.prompt,
    prevPrompt,
    relayCfg.wrapPrompt,
    relayCfg.noDialogue,
  );
  const effectiveRatio =
    node.genRatio && node.genRatio !== "auto" ? node.genRatio : video.genRatio;
  const relayRefs = [
    {
      nodeId: video.id,
      type: "image" as const,
      title: `${video.title || "原视频"} · 尾帧`,
      text: "",
      filePath: frames.lastPath,
      hasMedia: true,
    },
  ];
  if (options.videoEngine === "comfyui") {
    return await dispatchComfyGenerationForMediaNode({
      ctx,
      db,
      node,
      kind: "video",
      prompt: relayPrompt,
      refs: relayRefs,
      workflowId: options.workflowId ?? null,
      inPlaceLanding: false,
    });
  }
  return await dispatchVideoGeneration(ctx, db, node, {
    prompt: relayPrompt,
    extraImageRefs: relayRefs,
    genRatio: effectiveRatio,
  });
}

/** AI 提示词节点：复用 YoYo Agent 模型，支持反推 / 扩写 / 三视图 / 技能或自定义，支持 <<<SPLIT>>> 拆分多卡。*/
async function runLlmPromptTool(
  ctx: Ctx,
  db: Db,
  node: NodeRow,
  project: ProjectRow,
  inputs: NodeRow[],
  outDir: string,
  tag: string,
): Promise<GenDispatch> {
  let cfg: {
    mode?: string;
    profileId?: string;
    skillNames?: string[];
    threeViewPreset?: "normal" | "ghost";
    prompts?: Record<string, string>;
  } = {};
  const rawContent = (node.content ?? "").trim();
  if (rawContent.startsWith("{")) {
    try {
      const obj = JSON.parse(rawContent) as typeof cfg;
      if (obj && typeof obj === "object") cfg = obj;
    } catch {
      // ignore malformed json
    }
  }
  const llmImages: Array<{ label?: string; mimeType: string; base64: string }> = [];
  const llmTexts: string[] = [];

  for (const inp of inputs) {
    if ((inp.type === "image" || inp.type === "image-mask") && llmImages.length < 4) {
      const resolved = await resolveUsableFile(ctx, db, project, inp);
      if (resolved) {
        const f = await ctx.executePrivileged(Contracts.readMediaFile, {
          path: resolved.filePath,
        });
        llmImages.push({
          label: inp.title || "参考图",
          mimeType: f.contentType,
          base64: f.dataBase64,
        });
      }
    } else if (inp.type === "video" && llmImages.length < 4) {
      const resolved = await resolveUsableFile(ctx, db, project, inp);
      if (resolved) {
        try {
          const frames = await ctx.executePrivileged(Contracts.extractFrames, {
            input: resolved.filePath,
            outputDir: outDir,
            baseName: `llm-${tag}-${inp.id.slice(0, 6)}`,
            mode: "first",
            firstOffsetSec: 0,
            lastOffsetSec: 0.05,
            gridCols: 3,
            gridRows: 2,
            gridAuto: false,
          });
          if (frames.firstPath) {
            const f = await ctx.executePrivileged(Contracts.readMediaFile, {
              path: frames.firstPath,
            });
            llmImages.push({
              label: `${inp.title || "视频"} · 首帧`,
              mimeType: f.contentType,
              base64: f.dataBase64,
            });
          }
        } catch {
          // best-effort frame extraction
        }
      }
    } else if (inp.type === "text" || inp.type === "sticky-note" || inp.type === "config") {
      const t = (inp.prompt || inp.content || "").trim();
      if (t) llmTexts.push(t);
    }
  }

  const mode =
    cfg.mode === "reverse" ||
    cfg.mode === "expand" ||
    cfg.mode === "three-view" ||
    cfg.mode === "custom"
      ? cfg.mode
      : llmImages.length > 0
        ? "reverse"
        : "expand";
  const threeViewPreset = cfg.threeViewPreset === "ghost" ? "ghost" : "normal";
  let activeInstruction = (
    (cfg.prompts && typeof cfg.prompts === "object" ? cfg.prompts[mode] : undefined) ??
    node.prompt ??
    ""
  ).trim();
  if (mode === "three-view" && !activeInstruction) {
    activeInstruction =
      threeViewPreset === "ghost"
        ? "请根据参考图或设定生成幽灵人台（无头）三视图角色设定卡，固定 16:9"
        : "请根据参考图或设定生成正常三视图角色设定卡，固定 16:9";
  }
  if (llmImages.length === 0 && llmTexts.length === 0 && !activeInstruction) {
    return await toolFail(db, node.id, "请先连入图片/文本节点，或在卡片内填写提示词指令");
  }
  const skillNames = Array.isArray(cfg.skillNames) ? cfg.skillNames.filter(Boolean) : [];

  const threeViewPrompts: Record<"normal" | "ghost", string> = {
    normal:
      "你是严格遵循 yoyo-lira 写实角色设定规范的 AI 提示词专家。请根据输入参考图及用户要求，用流畅自然的中文散文（1000 汉字以内，纯正向描述、禁止使用否定词堆砌或手绘/原画/设定集等插画词）编写【正常三视图 · 16:9 写实角色设定卡】中文提示词，严格包含以下结构：\n" +
      "1) 整体构图：画面比例固定为 16:9 横版，在同一张无分割线、无边框的平坦中性灰棚拍背景与同一地面上，从左到右横向并排展示同一位真实人物的三联写实棚拍照片；\n" +
      "2) 左侧特写头像面板：证件照式构图，头部端正水平、正对镜头、视线平视、头发静止对称、中性表情；\n" +
      "3) 中间正面全身面板：人物站姿端正、正对镜头、双臂自然垂放体侧，完整呈现身材比例与从领口到鞋履的全套服装；\n" +
      "4) 右侧背面全身面板：正背对镜头站立，清晰记录背面发型与服装背部结构；\n" +
      "5) 在三联中重复锁定同一人物身份锚点与完全一致的服装材质细节，采用侧向主光、60/30/10 色彩比例分配与一条简洁的摄影技术参数描述；只输出最终中文提示词正文，不要多余寒暄。",
    ghost:
      "你是严格遵循 yoyo-lira-nohead（幽灵人台 / 无头三视图变体）规范的 AI 提示词专家。请根据输入参考图及用户要求，用流畅自然的中文散文（1000 汉字以内，不要使用负面标签堆砌，也不要使用手绘/原画/设定集等插画词）编写【幽灵人台（无头）三视图 · 16:9 写实角色设定卡】中文提示词，必须严格包含以下三联结构与核心描述：\n" +
      "1) 整体构图：画面比例固定为 16:9 横版，在同一张无分割线、无边框的平坦中性灰棚拍背景与同一地面上，从左到右横向并排展示三联写实棚拍照片，三个面板分工承载身份；\n" +
      "2) 左侧特写头像面板（全图唯一可读的人脸）：头部端正水平、正对镜头、视线平视、头发静止对称、中性表情；\n" +
      "3) 中间正面全身面板（幽灵人台 / 隐形穿着者，最关键）：必须明确写出中间正面全身展示的是由隐形穿着者撑起的同款服装（如同电商幽灵人台棚拍），具有自然的肩宽与肩斜轮廓、正面直立、双臂自然垂放体侧、约占面板高度四分之三；该面板中完全没有头、没有脖子、没有头发，肩膀上方直接留白为平坦中性灰背景，领口或连帽保持穿着时的空置立体形态且内部呈柔和阴影，仅承载身材比例、轮廓与从领口到鞋履的全套服装；\n" +
      "4) 右侧背面全身面板：保留头部以正背面视角完整记录背面发型与服装背部结构（不露脸）；\n" +
      "5) 在三联中保持服装材质、结构与细节完全一致，使用侧向主光、60/30/10 色彩比例与一条简洁的摄影技术参数描述；只输出最终中文提示词正文，不要多余寒暄。",
  };

  const sysPrompts: Record<string, string> = {
    reverse:
      "你是专业 AI 绘画与视频提示词专家。请仔细观察输入图片，反推出可直接用于 ComfyUI 或生图/生视频模型的高质量提示词（包含主体、构图、光线、镜头、风格与细节），只输出最终提示词正文，不要多余寒暄。",
    expand:
      "你是专业 AI 提示词优化专家。请将用户的简短想法或草稿扩写润色为细节丰富、画面感强、可直接用于生成的高质量提示词，只输出最终提示词正文，不要多余寒暄。",
    "three-view": threeViewPrompts[threeViewPreset],
    custom:
      "你是专业 AI 提示词与分镜助手。请严格按照用户的自定义指令与输入内容生成高质量结果，只输出最终结果正文，不要多余寒暄。",
  };

  let sysBase: string;
  if (mode === "custom" && skillNames.length > 0) {
    sysBase =
      "你是一个严格遵循 Skill 规范的 AI 提示词助手。请严格按照下方 Active Skill Packs 中的规则、模板、数量与输出格式要求完成任务，不要擅自删减或合并条目。如果任务需要输出多条彼此独立的提示词（例如多个分镜或视频提示词），请在每条独立提示词之间使用单独一行的 `<<<SPLIT>>>` 分隔；若只需单条结果则不要输出分隔符。";
  } else {
    sysBase = sysPrompts[mode] ?? sysPrompts.custom!;
    if (skillNames.length > 0 && mode !== "three-view") {
      sysBase +=
        "\n\n重要：用户已显式指定以下 Skill 技能规范，请优先严格遵循 Active Skill Packs 中的模板、结构、数量与约束。若 Skill 要求输出多条独立提示词，请在每条之间用单独一行的 `<<<SPLIT>>>` 分隔。";
    }
  }

  const parts: string[] = [];
  if (activeInstruction) parts.push(`指令：${activeInstruction}`);
  if (llmTexts.length > 0) parts.push(`参考文本：\n${llmTexts.join("\n---\n")}`);
  if (parts.length === 0) parts.push("请根据输入图片反推高质量生成提示词。");

  const resultText = await callAgentLlm({
    systemPrompt: sysBase,
    userText: parts.join("\n\n"),
    images: llmImages,
    profileId: cfg.profileId || null,
    skillNames: mode === "three-view" ? [] : skillNames,
    timeoutMs: 180_000,
  });

  const segments = resultText
    .split("<<<SPLIT>>>")
    .map((s) => s.trim())
    .filter(Boolean);
  const finalSegments = segments.length > 0 ? segments : [resultText];
  const baseTitle = node.title || "AI 提示词";
  for (let i = 0; i < finalSegments.length; i++) {
    const seg = finalSegments[i]!;
    const cardTitle =
      finalSegments.length === 1 ? `${baseTitle} · 结果` : `${baseTitle} · ${i + 1}`;
    await attachResultNode(db, node, {
      type: "text",
      mediaBlobKey: null,
      mimeType: null,
      filePath: null,
      title: cardTitle,
      content: seg,
      prompt: seg,
    });
  }
  return { status: "done", error: null };
}

export async function runToolDispatch(
  ctx: Ctx,
  db: Db,
  node: NodeRow,
  options: ToolRunOptions = {},
): Promise<GenDispatch> {
  const project = await getProjectRow(db, node.projectId);
  if (!project) return toolFail(db, node.id, "项目不存在");
  const inputs = await collectInputs(db, node);
  const outDir = expandHome(project.workspaceDir);
  const tag = node.id.slice(0, 8);
  try {
    if (node.type === "video-frames" || node.type === "audio-extract") {
      return await runFramesExtractTool(ctx, db, node, project, inputs, options, outDir, tag);
    }
    if (node.type === "video-relay") {
      return await runVideoRelayTool(ctx, db, node, project, inputs, options, outDir, tag);
    }
    if (node.type === "video-compose") {
      return await runVideoComposeTool(ctx, db, node, project, inputs, options, outDir, tag);
    }
    if (node.type === "prompt-reverse") {
      return await runPromptReverseTool(ctx, db, node, project, inputs, options, outDir, tag);
    }
    if (node.type === "llm-prompt") {
      return await runLlmPromptTool(ctx, db, node, project, inputs, outDir, tag);
    }
    return await toolFail(db, node.id, "不是工具节点");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return await toolFail(db, node.id, message);
  }
}

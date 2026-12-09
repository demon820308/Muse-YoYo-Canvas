// Runtime helpers over canvas nodes, moved out of types.ts (which
// keeps only type definitions and pure constant tables): node-kind
// guards, chip-token cleanup, and the canvas list's label / preview
// text.

import {
  SEQ_TYPE_LABEL,
  type CanvasNode,
  type NodeType,
  type ToolNodeType,
} from "./types";

/** Node types whose content counts as text when gathered as an input
 * (config context on the server mirrors this list). */
export function isTextSourceType(type: NodeType): boolean {
  return type === "text" || type === "config" || type === "sticky-note";
}
export function isToolNodeType(type: NodeType): type is ToolNodeType {
  return (
    type === "video-frames" ||
    type === "video-relay" ||
    type === "audio-extract" ||
    type === "video-compose" ||
    type === "prompt-reverse" ||
    type === "image-mask" ||
    type === "llm-prompt"
  );
}
/** Replace @[node:id] chip tokens with a readable @引用 marker. */
export function stripChipTokens(text: string): string {
  return text.replace(/@\[node:[^\]]+\]/g, "@引用");
}
/** The canvas list's row heading for a node. A numbered node reads
 * "#NN - 类型 - 名字" for the media generation kinds (image / video /
 * audio) and "#NN - 类型" for everything else (text, tools, config,
 * sticky notes) — those rows never show the node's own name. A legacy
 * node with no number (seq null, pre-numbering stock) keeps the
 * plain title it has always shown. */
export function nodeListLabel(node: CanvasNode): string {
  if (node.seq == null) return node.title;
  const num = `#${String(node.seq).padStart(2, "0")}`;
  const label = SEQ_TYPE_LABEL[node.type];
  if (node.type === "image" || node.type === "video" || node.type === "audio") {
    return `${num} - ${label} - ${node.title}`;
  }
  return `${num} - ${label}`;
}
export function nodePreviewText(node: CanvasNode): string {
  if (node.type === "config") return node.prompt || node.content || "";
  if (node.type === "video-relay") {
    const content = node.content.trim().startsWith("{") ? "" : node.content;
    return node.prompt || content;
  }
  return node.content || node.prompt || "";
}
export function isMediaUrl(content: string): boolean {
  return (
    content.startsWith("data:image/") ||
    content.startsWith("http://") ||
    content.startsWith("https://")
  );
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
const CJK_RE = /[\u4e00-\u9fff]/;
const LATIN_RE = /[A-Za-z]/;

function truncateAtBoundary(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  for (const sep of ["。", "；", ". ", "; ", " "]) {
    const idx = cut.lastIndexOf(sep);
    if (idx >= Math.floor(maxLen / 2)) {
      const end = sep === "。" || sep === "；" ? idx + 1 : idx;
      return cut.slice(0, end).replace(/[ ,;；，]+$/, "");
    }
  }
  return cut.replace(/[ ,;；，]+$/, "");
}

function isEnglishDominant(text: string): boolean {
  return Boolean(text) && LATIN_RE.test(text) && !CJK_RE.test(text);
}

export function extractAudioCues(prevPrompt: string, maxLen = 480, excludeVocal = false): string {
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
    const cleaned = p.replace(STRUCTURED_KEY_RE, "").replace(/^["'`\s]+|["'`\s]+$/g, "");
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      picked.push(cleaned);
    }
  }
  if (picked.length === 0) return "";
  const joiner = isEnglishDominant(raw) ? "; " : "；";
  let out = "";
  for (const seg of picked) {
    const cand = out ? `${out}${joiner}${seg}` : seg;
    if (cand.length <= maxLen) {
      out = cand;
    } else if (!out) {
      out = truncateAtBoundary(seg, maxLen);
      break;
    } else {
      break;
    }
  }
  return out;
}

export function parseVideoRelayConfig(content: string | null | undefined): {
  lastOffsetSec: number;
  wrapPrompt: boolean;
  h3Format: boolean;
  noDialogue: boolean;
  videoEngine: "muse" | "comfyui";
  workflowId: string;
  llmProfileId: string;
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
          videoEngine: obj.videoEngine === "comfyui" ? "comfyui" : "muse",
          workflowId: typeof obj.workflowId === "string" ? obj.workflowId : "",
          llmProfileId: typeof obj.llmProfileId === "string" ? obj.llmProfileId : "",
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
    videoEngine: "muse",
    workflowId: "",
    llmProfileId: "",
    legacyPrompt: raw,
  };
}

export function collectVideoRelayPromptInput(node: CanvasNode, inputs: CanvasNode[]): string {
  const { legacyPrompt } = parseVideoRelayConfig(node.content);
  const own = (node.prompt || legacyPrompt).trim();
  const textParts = inputs
    .filter((n) => isTextSourceType(n.type))
    .map((n) => (n.content || n.prompt).trim())
    .filter(Boolean);
  return [own, ...textParts].filter(Boolean).join("\n").trim();
}

export function injectNoDialogue(text: string, isH3 = false): string {
  const base = text.trim();
  if (!base) return "";
  if (NO_DIALOGUE_PRESENT_RE.test(base)) return base;
  if (isH3 || H3_SOUNDSCAPE_RE.test(base)) {
    return base.replace(
      H3_SOUNDSCAPE_RE,
      "$1 No dialogue, no spoken voice, characters remain completely silent.",
    );
  }
  return `${base}, no dialogue, no spoken voice, characters remain silent`;
}

export function buildVideoRelayPreviewPrompt(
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

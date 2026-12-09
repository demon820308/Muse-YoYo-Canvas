// comfyui-compiler.ts — ComfyUI UI-JSON -> API Prompt compiler & semantic port/output analyzer.
// Ported from ComfyUI-YoYo-Canvas/yoyo/workflow_compiler.py.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getComfyObjectInfo, readComfyUiConfig } from "../../../local/comfyui";

export const PORT_KIND_BY_CLASS: Record<string, "image" | "text" | "number" | "media"> = {
  YoYoLiteInputImage: "image",
  YoYoLiteInputText: "text",
  YoYoLiteInputNumber: "number",
  YoYoLiteInputMedia: "media",
  YoYoInputImage: "image",
  YoYoInputText: "text",
  YoYoInputNumber: "number",
  YoYoInputMedia: "media",
};

export const OUTPUT_MARKER_CLASSES = new Set(["YoYoLiteOutput", "YoYoOutput"]);

const SEED_MODES = new Set(["fixed", "increment", "decrement", "randomize"]);
const UI_ONLY_WIDGET_KEYS = new Set([
  "videopreview",
  "upload",
  "choose file to upload",
  "choose video to upload",
  "choose audio to upload",
  "choose image to upload",
  "audioUI",
  "control_after_generate",
  "Update inputs",
]);
const REROUTE_CLASSES = new Set(["Reroute", "Reroute (rgthree)"]);
const EXTRA_VIRTUAL_CLASSES = new Set([
  "Fast Groups Bypasser (rgthree)",
  "Fast Groups Muter (rgthree)",
  "Fast Actions Button (rgthree)",
  "Bookmark (rgthree)",
  "VHS_SelectLatest",
]);
const FRONTEND_IMPLICIT_CLASSES = new Set([
  "Anything Everywhere",
  "Anything Everywhere3",
  "Anything Everywhere?",
  "Prompts Everywhere",
  "Seed Everywhere",
]);
const SET_NODE_CLASSES = new Set(["SetNode", "easy setNode"]);
const GET_NODE_CLASSES = new Set(["GetNode", "easy getNode"]);
const WIDGET_IO_TYPES = new Set([
  "INT",
  "FLOAT",
  "STRING",
  "BOOLEAN",
  "COMBO",
  "COMFY_DYNAMICCOMBO_V3",
  "COMFY_DYNAMICGROUP_V3",
  "COLOR",
  "COLORS",
  "BOUNDING_BOX",
  "BOUNDING_BOXES",
  "CURVE",
  "RANGE",
  "VIDEO_EDIT",
  "RESOLUTION_PREVIEW",
  "IMAGECOMPARE",
  "ARRAY",
  "DICT",
  "HISTOGRAM",
  "CHART",
  "PAINTER",
  "COMPOSITOR",
  "MARKDOWN",
  "TEXTAREA",
  "GALLERIA",
  "LIGHT_INFO_PREVIEW",
]);
const SYSTEM_HIDDEN_TYPES = new Set([
  "PROMPT",
  "DYNPROMPT",
  "EXTRA_PNGINFO",
  "UNIQUE_ID",
  "AUTH_TOKEN_COMFY_ORG",
  "API_KEY_COMFY_ORG",
  "COMFY_USAGE_SOURCE",
  "EXECUTION_LIST",
]);
const PURE_VALUE_CLASSES = new Set([
  "PrimitiveNode",
  "PrimitiveString",
  "PrimitiveStringMultiline",
  "PrimitiveInt",
  "PrimitiveFloat",
  "PrimitiveBoolean",
  "TextInput_",
  "DF_Text_Box",
  "CR Prompt Text",
  "CR Text",
  "Float",
  "easy seed",
]);
const COMMENT_NODE_CLASSES = new Set([
  "Note",
  "MarkdownNote",
  "孤海注释",
  "AUSBOSS_NODES_WorkflowNote",
  "Note (rgthree)",
]);
const SAVE_IMAGE_CLASSES = new Set([
  "SaveImage",
  "SaveImageAdvanced",
  "AUSBOSS_NODES_SaveImage",
  "SaveAnimatedWEBP",
  "SaveAnimatedPNG",
]);
const PREVIEW_IMAGE_CLASSES = new Set([
  "PreviewImage",
  "ImageCompare",
  "Image Comparer (rgthree)",
]);
const SAVE_VIDEO_CLASSES = new Set(["SaveVideo", "VHS_VideoCombine"]);
const SAVE_AUDIO_CLASSES = new Set(["SaveAudio", "SaveAudioMP3", "SaveAudioOpus"]);
const PREVIEW_AUDIO_CLASSES = new Set(["PreviewAudio"]);
const PREVIEW_TEXT_CLASSES = new Set([
  "PreviewAny",
  "easy showAnything",
  "GoohaiDisplayAny",
]);
const IMAGE_UPLOAD_CLASSES = new Set(["LoadImage", "LoadImageGoohai", "LoadImageMask"]);
const VIDEO_UPLOAD_CLASSES = new Set(["LoadVideo", "VHS_LoadVideo"]);
const AUDIO_UPLOAD_CLASSES = new Set(["LoadAudio"]);

const DEFAULT_ASPECT_RATIOS = [
  "16:9 (Widescreen)",
  "9:16 (Portrait)",
  "1:1 (Square)",
  "4:3 (Standard)",
  "3:4 (Portrait Standard)",
  "3:2 (Photography)",
  "2:3 (Portrait Photo)",
  "21:9 (Ultrawide)",
];

const VIRTUAL_TYPES = new Set([
  ...SET_NODE_CLASSES,
  ...GET_NODE_CLASSES,
  ...REROUTE_CLASSES,
  ...COMMENT_NODE_CLASSES,
  ...EXTRA_VIRTUAL_CLASSES,
  "PrimitiveNode",
]);

function deepClone<T>(v: T): T {
  return structuredClone(v);
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cmpNodeId(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isApiPrompt(data: unknown): data is Record<string, any> {
  if (!isPlainObject(data) || Object.keys(data).length === 0) return false;
  if ("nodes" in data && Array.isArray(data.nodes)) return false;
  return Object.values(data).every(
    (v) => isPlainObject(v) && typeof v.class_type === "string",
  );
}

export function isUiWorkflow(data: unknown): data is Record<string, any> {
  return isPlainObject(data) && Array.isArray(data.nodes);
}

function specOpts(spec: unknown): Record<string, any> {
  if (Array.isArray(spec) && spec.length > 1 && isPlainObject(spec[1])) {
    return spec[1];
  }
  return {};
}

function isWidgetInput(spec: unknown): boolean {
  if (!Array.isArray(spec) || spec.length === 0) return false;
  const first = spec[0];
  const opts = specOpts(spec);
  if (opts.forceInput || opts.defaultInput) return false;
  if (Array.isArray(first)) return true;
  if (typeof opts.widgetType === "string") return true;
  return typeof first === "string" && WIDGET_IO_TYPES.has(first);
}

function iterOrderedSpecs(
  nodeInfo: Record<string, any>,
  rawInput?: Record<string, any>,
): Array<[string, any, string]> {
  const inp = rawInput ?? (isPlainObject(nodeInfo.input) ? nodeInfo.input : {});
  const orderMap = rawInput === undefined && isPlainObject(nodeInfo.input_order)
    ? nodeInfo.input_order
    : null;
  const out: Array<[string, any, string]> = [];
  for (const secName of ["required", "optional"] as const) {
    const sec = inp[secName];
    if (!isPlainObject(sec)) continue;
    const seen = new Set<string>();
    if (orderMap && Array.isArray(orderMap[secName])) {
      for (const k of orderMap[secName]) {
        const ks = String(k);
        if (ks in sec && !seen.has(ks)) {
          out.push([ks, sec[ks], secName]);
          seen.add(ks);
        }
      }
    }
    for (const [k, v] of Object.entries(sec)) {
      if (!seen.has(k)) {
        out.push([k, v, secName]);
      }
    }
  }
  return out;
}

function expandClassInputs(
  rawInput: Record<string, any>,
  liveInputs: Record<string, any>,
): {
  reqOut: Record<string, any>;
  optOut: Record<string, any>;
  hiddenRaw: Record<string, any>;
} {
  const reqOut: Record<string, any> = {};
  const optOut: Record<string, any> = {};
  const hiddenRaw = isPlainObject(rawInput.hidden) ? rawInput.hidden : {};

  function walk(curr: Record<string, any>, prefix: string) {
    for (const secName of ["required", "optional"] as const) {
      const sec = curr[secName];
      if (!isPlainObject(sec)) continue;
      const targetSec = secName === "required" ? reqOut : optOut;
      for (const [k, spec] of Object.entries(sec)) {
        if (!Array.isArray(spec) || spec.length === 0) continue;
        const ioType = spec[0];
        const opts = specOpts(spec);
        const fullId = prefix ? `${prefix}.${k}` : k;

        if (ioType === "COMFY_DYNAMICCOMBO_V3") {
          targetSec[fullId] = spec;
          const selKey = liveInputs[fullId];
          for (const opt of opts.options ?? []) {
            if (isPlainObject(opt) && opt.key === selKey) {
              if (isPlainObject(opt.inputs)) {
                walk(opt.inputs, fullId);
              }
              break;
            }
          }
        } else if (ioType === "COMFY_AUTOGROW_V3") {
          const tpl = isPlainObject(opts.template) ? opts.template : {};
          const tplInp = isPlainObject(tpl.input) ? tpl.input : {};
          let tplSpec: any = null;
          let tplReq = true;
          for (const tSec of ["required", "optional"] as const) {
            const d = tplInp[tSec];
            if (isPlainObject(d) && Object.keys(d).length > 0) {
              tplSpec = Object.values(d)[0];
              tplReq = tSec === "required";
              break;
            }
          }
          if (tplSpec === null) continue;
          const minCnt = Number(tpl.min ?? 0);
          let names: string[];
          if (Array.isArray(tpl.names)) {
            names = tpl.names.slice(0, 100).map(String);
          } else {
            const pfx = String(tpl.prefix ?? "");
            const maxCnt = Number(tpl.max ?? 10);
            names = Array.from({ length: maxCnt }, (_, i) => `${pfx}${i}`);
          }
          names.forEach((cname, i) => {
            const cid = `${fullId}.${cname}`;
            if (i < minCnt && tplReq) reqOut[cid] = tplSpec;
            else optOut[cid] = tplSpec;
          });
        } else if (ioType === "COMFY_DYNAMICSLOT_V3") {
          targetSec[fullId] = spec;
          if (fullId in liveInputs && isPlainObject(opts.inputs)) {
            walk(opts.inputs, fullId);
          }
        } else if (ioType === "COMFY_DYNAMICGROUP_V3") {
          const tpl = isPlainObject(opts.template) ? opts.template : {};
          const fieldSpecs = new Map<string, [any, string]>();
          for (const cat of ["required", "optional"] as const) {
            const catObj = isPlainObject(tpl[cat]) ? tpl[cat] : {};
            for (const [fid, fspec] of Object.entries(catObj)) {
              fieldSpecs.set(fid, [fspec, cat]);
            }
          }
          const grpPfx = `${fullId}.`;
          const rows = new Set<number>();
          for (const lk of Object.keys(liveInputs)) {
            if (!lk.startsWith(grpPfx)) continue;
            const rest = lk.slice(grpPfx.length);
            const dot = rest.indexOf(".");
            if (dot <= 0) continue;
            const idxS = rest.slice(0, dot);
            const fid = rest.slice(dot + 1);
            if (/^\d+$/.test(idxS) && fieldSpecs.has(fid)) {
              rows.add(Number(idxS));
            }
          }
          for (const row of rows) {
            for (const [fid, [fspec, cat]] of fieldSpecs.entries()) {
              (cat === "required" ? reqOut : optOut)[`${fullId}.${row}.${fid}`] = fspec;
            }
          }
        } else {
          targetSec[fullId] = spec;
        }
      }
    }
  }

  walk(rawInput, "");
  return { reqOut, optOut, hiddenRaw };
}

function isSystemHiddenSpec(spec: unknown): boolean {
  if (Array.isArray(spec) && spec.length > 0 && typeof spec[0] === "string") {
    return SYSTEM_HIDDEN_TYPES.has(spec[0].toUpperCase());
  }
  if (typeof spec === "string") {
    return SYSTEM_HIDDEN_TYPES.has(spec.toUpperCase());
  }
  return false;
}

type LinkTuple = [string, number, string, number, string];

function normalizeLinksMap(rawLinks: unknown): Map<string, LinkTuple> {
  const out = new Map<string, LinkTuple>();
  if (!Array.isArray(rawLinks)) return out;
  for (const ln of rawLinks) {
    if (Array.isArray(ln) && ln.length >= 5) {
      out.set(String(ln[0]), [
        String(ln[1]),
        Number(ln[2]),
        String(ln[3]),
        Number(ln[4]),
        ln.length > 5 ? String(ln[5] ?? "") : "",
      ]);
    } else if (isPlainObject(ln) && "id" in ln) {
      out.set(String(ln.id), [
        String(ln.origin_id ?? ""),
        Number(ln.origin_slot ?? 0),
        String(ln.target_id ?? ""),
        Number(ln.target_slot ?? 0),
        String(ln.type ?? ""),
      ]);
    }
  }
  return out;
}

function hasControlAfterGenerate(name: string, spec: unknown): boolean {
  if (!Array.isArray(spec) || spec.length === 0) return false;
  const opts = specOpts(spec);
  if (opts.control_after_generate === false) return false;
  return Boolean(
    opts.control_after_generate ||
      (spec[0] === "INT" && (name === "seed" || name === "noise_seed" || name === "种子值")),
  );
}

function hasUploadWidget(spec: unknown): boolean {
  const opts = specOpts(spec);
  return Boolean(
    opts.image_upload ||
      opts.video_upload ||
      opts.audio_upload ||
      opts.mesh_upload ||
      opts.animated_image_upload ||
      opts.file_upload,
  );
}

function extractWidgetsForNode(
  node: Record<string, any>,
  objectInfo: Record<string, any>,
): Record<string, any> {
  const named = node.widgets_values_named;
  if (isPlainObject(named) && Object.keys(named).length > 0) {
    const out: Record<string, any> = {};
    if (typeof named.control_after_generate === "string" && SEED_MODES.has(named.control_after_generate)) {
      out._seed_control = named.control_after_generate;
    }
    for (const [k, v] of Object.entries(named)) {
      if (!UI_ONLY_WIDGET_KEYS.has(k)) out[k] = deepClone(v);
    }
    return out;
  }

  const wv = node.widgets_values;
  if (isPlainObject(wv)) {
    const out: Record<string, any> = {};
    if (typeof wv.control_after_generate === "string" && SEED_MODES.has(wv.control_after_generate)) {
      out._seed_control = wv.control_after_generate;
    }
    for (const [k, v] of Object.entries(wv)) {
      if (!UI_ONLY_WIDGET_KEYS.has(k)) out[k] = deepClone(v);
    }
    return out;
  }

  if (!Array.isArray(wv) || wv.length === 0) return {};

  const ctype = String(node.type ?? "");
  const info = objectInfo[ctype];
  if (isPlainObject(info)) {
    const result: Record<string, any> = {};
    let idx = 0;

    function consumeFromInputDict(rawInp: Record<string, any>, prefix: string, useOrder: boolean) {
      const ordered = useOrder ? iterOrderedSpecs(info, rawInp) : iterOrderedSpecs({}, rawInp);
      for (const [name, spec] of ordered) {
        if (idx >= wv.length) break;
        if (!Array.isArray(spec) || spec.length === 0) continue;
        const ioType = spec[0];
        const opts = specOpts(spec);
        const fullName = `${prefix}${name}`;

        if (ioType === "COMFY_DYNAMICCOMBO_V3") {
          let val = deepClone(wv[idx++]);
          const dynOpts = Array.isArray(opts.options) ? opts.options : [];
          if (typeof val === "number" && Number.isInteger(val) && val >= 0 && val < dynOpts.length) {
            val = dynOpts[val]?.key ?? val;
          } else if ((val === null || val === undefined) && dynOpts.length > 0) {
            val = dynOpts[0]?.key;
          }
          result[fullName] = val;
          for (const opt of dynOpts) {
            if (isPlainObject(opt) && opt.key === val && isPlainObject(opt.inputs)) {
              consumeFromInputDict(opt.inputs, `${fullName}.`, false);
              break;
            }
          }
        } else if (ioType === "COMFY_DYNAMICGROUP_V3") {
          const rowCount = typeof wv[idx] === "number" && Number.isInteger(wv[idx]) ? wv[idx] : 0;
          idx++;
          const tpl = isPlainObject(opts.template) ? opts.template : {};
          for (let r = 0; r < Math.max(0, rowCount); r++) {
            consumeFromInputDict(tpl, `${fullName}.${r}.`, false);
          }
        } else if (isWidgetInput(spec)) {
          if (ioType === "IMAGECOMPARE") continue;
          result[fullName] = deepClone(wv[idx++]);
          if (
            hasControlAfterGenerate(name, spec) &&
            idx < wv.length &&
            typeof wv[idx] === "string" &&
            SEED_MODES.has(wv[idx])
          ) {
            result._seed_control = wv[idx++];
          }
          if (
            hasUploadWidget(spec) &&
            idx < wv.length &&
            typeof wv[idx] === "string" &&
            ["image", "audio", "video", "mesh", "file"].includes(wv[idx])
          ) {
            idx++;
          }
        }
      }
    }

    consumeFromInputDict(isPlainObject(info.input) ? info.input : {}, "", true);
    return result;
  }

  // Fallback when node is absent from objectInfo (e.g. PrimitiveNode or offline)
  const slotWidgets: string[] = [];
  for (const slot of node.inputs ?? []) {
    if (isPlainObject(slot) && isPlainObject(slot.widget) && slot.widget.name) {
      slotWidgets.push(String(slot.widget.name));
    }
  }

  const result: Record<string, any> = {};
  if (slotWidgets.length > 0) {
    let idx = 0;
    for (const wname of slotWidgets) {
      if (idx >= wv.length) break;
      if (
        ["upload", "choose file to upload", "choose video to upload", "choose audio to upload"].includes(wname) &&
        typeof wv[idx] === "string" &&
        ["image", "audio", "video", "mesh", "file"].includes(wv[idx])
      ) {
        idx++;
        continue;
      }
      result[wname] = deepClone(wv[idx++]);
      if (
        (wname === "seed" || wname === "noise_seed" || wname === "种子值") &&
        idx < wv.length &&
        typeof wv[idx] === "string" &&
        SEED_MODES.has(wv[idx])
      ) {
        result._seed_control = wv[idx++];
      }
    }
    return result;
  }

  wv.forEach((val, i) => {
    if (i === 1 && ctype === "PrimitiveNode" && typeof val === "string" && SEED_MODES.has(val)) {
      result._seed_control = val;
      return;
    }
    result[`_pos_${i}`] = deepClone(val);
  });
  return result;
}

function isSlotTypeCompatible(sourceType: string, targetType: string): boolean {
  if (!sourceType || !targetType) return true;
  if (
    sourceType === "*" ||
    sourceType === "COMFY_MATCHTYPE_V3" ||
    targetType === "*" ||
    targetType === "COMFY_MATCHTYPE_V3"
  ) {
    return true;
  }
  if (sourceType === targetType) return true;
  const srcParts = new Set(sourceType.split(",").map((s) => s.trim()).filter(Boolean));
  for (const t of targetType.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (srcParts.has(t)) return true;
  }
  return false;
}

type FlatNode = {
  id: string;
  class_type: string;
  title: string;
  mode: number;
  scope: string;
  inputs: Array<Record<string, any>>;
  outputs: Array<Record<string, any>>;
  widgets: Record<string, any>;
};

function flattenUiGraph(
  uiGraph: Record<string, any>,
  objectInfo: Record<string, any>,
  unbypassIds?: Set<string>,
): { flatNodes: Record<string, FlatNode>; warnings: string[] } {
  const subgraphsById = new Map<string, Record<string, any>>();
  function collectSubgraphs(rootObj: Record<string, any>) {
    const sgs = rootObj?.definitions?.subgraphs ?? [];
    if (!Array.isArray(sgs)) return;
    for (const sg of sgs) {
      if (isPlainObject(sg) && sg.id) {
        const sid = String(sg.id);
        if (!subgraphsById.has(sid)) {
          subgraphsById.set(sid, sg);
          collectSubgraphs(sg);
        }
      }
    }
  }
  collectSubgraphs(uiGraph);

  const flatNodes: Record<string, FlatNode> = {};
  const warnings: string[] = [];
  const unbypass = new Set(unbypassIds ?? []);

  function expandGraph(
    graphObj: Record<string, any>,
    prefix: string,
    outerInputSources: Map<number, [string, number]>,
    outerWidgetOverrides: Record<string, any>,
    inheritedMode: number,
  ): Map<number, [string, number]> {
    const linksMap = normalizeLinksMap(graphObj.links);
    const nodesList = Array.isArray(graphObj.nodes) ? graphObj.nodes : [];

    const localNodesById = new Map<string, Record<string, any>>();
    for (const rawN of nodesList) {
      if (!isPlainObject(rawN) || rawN.id === undefined || rawN.id === null) continue;
      localNodesById.set(String(rawN.id), rawN);
    }

    if (unbypass.size > 0) {
      const queue = [...localNodesById.keys()].filter((nid) => unbypass.has(`${prefix}${nid}`));
      while (queue.length > 0) {
        const curId = queue.pop()!;
        for (const [srcId, , dstId] of linksMap.values()) {
          if (srcId !== curId || !localNodesById.has(dstId)) continue;
          const dstFlat = `${prefix}${dstId}`;
          if (!unbypass.has(dstFlat) && Number(localNodesById.get(dstId)?.mode ?? 0) === 4) {
            unbypass.add(dstFlat);
            queue.push(dstId);
          }
        }
      }
    }

    function resolveLocalSource(origId: string, origSlot: number): [string, number] | null {
      if (origId === "-10") return outerInputSources.get(origSlot) ?? null;
      if (localNodesById.has(origId)) return [`${prefix}${origId}`, origSlot];
      return null;
    }

    const sgOutputsCache = new Map<string, Map<number, [string, number]>>();
    const expandingStack = new Set<string>();

    function ensureNodeExpanded(rawNid: string) {
      if (sgOutputsCache.has(rawNid) || `${prefix}${rawNid}` in flatNodes || expandingStack.has(rawNid)) {
        return;
      }
      const rawN = localNodesById.get(rawNid);
      if (!rawN) return;
      expandingStack.add(rawNid);
      const ctype = String(rawN.type ?? "");
      const flatId = `${prefix}${rawNid}`;
      let nodeMode = Number(rawN.mode ?? 0);
      if ((inheritedMode === 2 || inheritedMode === 4) && nodeMode === 0) {
        nodeMode = inheritedMode;
      }
      if (unbypass.has(flatId)) nodeMode = 0;

      const resolvedInputs: Array<Record<string, any>> = [];
      for (const slot of rawN.inputs ?? []) {
        if (!isPlainObject(slot)) continue;
        const sCopy = deepClone(slot);
        const lid = slot.link;
        let upRef: [string, number] | null = null;
        if (lid !== undefined && lid !== null && linksMap.has(String(lid))) {
          const [oId, oSlot] = linksMap.get(String(lid))!;
          const oNode = localNodesById.get(oId);
          if (oNode && subgraphsById.has(String(oNode.type ?? ""))) {
            ensureNodeExpanded(oId);
            upRef = sgOutputsCache.get(oId)?.get(oSlot) ?? null;
          } else {
            upRef = resolveLocalSource(oId, oSlot);
          }
        }
        sCopy._resolved_source = upRef;
        resolvedInputs.push(sCopy);
      }

      const widgets = extractWidgetsForNode(rawN, objectInfo);
      const sgInList = Array.isArray(graphObj.inputs) ? graphObj.inputs : [];
      resolvedInputs.forEach((sCopy, slotIdx) => {
        const wname = sCopy?.widget?.name;
        if (!wname || sCopy._resolved_source !== null) return;
        const linkId = sCopy.link;
        const linkInfo = linkId !== undefined && linkId !== null ? linksMap.get(String(linkId)) : undefined;
        if (!linkInfo) return;
        const [oId, oSlot, tgtId, tgtSlot] = linkInfo;
        if (tgtId === rawNid && tgtSlot === slotIdx && oId === "-10") {
          if (oSlot >= 0 && oSlot < sgInList.length) {
            const sgInName = String(sgInList[oSlot]?.name ?? "");
            if (sgInName in outerWidgetOverrides && outerWidgetOverrides[sgInName] != null) {
              widgets[String(wname)] = deepClone(outerWidgetOverrides[sgInName]);
            }
          }
        }
      });

      if (subgraphsById.has(ctype)) {
        if (nodeMode === 4) {
          const rawOuts = deepClone(Array.isArray(rawN.outputs) ? rawN.outputs : []);
          flatNodes[flatId] = {
            id: flatId,
            class_type: ctype,
            title: String(rawN.title ?? ""),
            mode: nodeMode,
            scope: prefix,
            inputs: resolvedInputs,
            outputs: rawOuts,
            widgets,
          };
          const outM = new Map<number, [string, number]>();
          rawOuts.forEach((_: any, idx: number) => outM.set(idx, [flatId, idx]));
          sgOutputsCache.set(rawNid, outM);
        } else {
          const sgDef = subgraphsById.get(ctype)!;
          const innerInSources = new Map<number, [string, number]>();
          resolvedInputs.forEach((sCopy, sIdx) => {
            if (sCopy._resolved_source) innerInSources.set(sIdx, sCopy._resolved_source);
          });
          const sgOut = expandGraph(sgDef, `${flatId}:`, innerInSources, widgets, nodeMode);
          sgOutputsCache.set(rawNid, sgOut);
        }
      } else {
        if (FRONTEND_IMPLICIT_CLASSES.has(ctype)) {
          warnings.push(`工作流包含前端隐式连线节点「${ctype}」`);
        }
        flatNodes[flatId] = {
          id: flatId,
          class_type: ctype,
          title: String(rawN.title ?? ""),
          mode: nodeMode,
          scope: prefix,
          inputs: resolvedInputs,
          outputs: deepClone(Array.isArray(rawN.outputs) ? rawN.outputs : []),
          widgets,
        };
      }
      expandingStack.delete(rawNid);
    }

    for (const nid of localNodesById.keys()) {
      ensureNodeExpanded(nid);
    }

    const outMap = new Map<number, [string, number]>();
    for (const [origId, origSlot, tgtId, tgtSlot] of linksMap.values()) {
      if (tgtId === "-20") {
        const resolved = sgOutputsCache.has(origId)
          ? sgOutputsCache.get(origId)?.get(origSlot) ?? null
          : resolveLocalSource(origId, origSlot);
        if (resolved) outMap.set(tgtSlot, resolved);
      }
    }
    return outMap;
  }

  expandGraph(uiGraph, "", new Map(), {}, 0);
  return { flatNodes, warnings };
}

function allowedWidgetKeys(
  reqSpec: Record<string, any>,
  optSpec: Record<string, any>,
  hiddenSpec: Record<string, any>,
): Set<string> {
  const allowed = new Set<string>([...Object.keys(reqSpec), ...Object.keys(optSpec)]);
  for (const [hk, hspec] of Object.entries(hiddenSpec)) {
    if (!isSystemHiddenSpec(hspec)) allowed.add(hk);
  }
  for (const spec of [...Object.values(reqSpec), ...Object.values(optSpec)]) {
    const opts = specOpts(spec);
    if (isPlainObject(opts.formats)) {
      for (const entries of Object.values(opts.formats)) {
        if (Array.isArray(entries)) {
          for (const item of entries) {
            if (Array.isArray(item) && typeof item[0] === "string") allowed.add(item[0]);
          }
        }
      }
    }
  }
  return allowed;
}

function normalizeComboValue(val: any, spec: unknown): any {
  if (!Array.isArray(spec) || spec.length === 0) return val;
  const opts = specOpts(spec);
  const ioType = spec[0];
  let comboOpts: any[] | null = null;
  if (Array.isArray(ioType)) {
    comboOpts = ioType;
  } else if (ioType === "COMBO" && Array.isArray(opts.options)) {
    comboOpts = opts.options;
  } else if (ioType === "COMFY_DYNAMICCOMBO_V3" && Array.isArray(opts.options)) {
    comboOpts = opts.options
      .filter((o: any) => isPlainObject(o) && "key" in o)
      .map((o: any) => o.key);
  }

  if ((val === null || val === undefined) && "default" in opts) {
    return deepClone(opts.default);
  }
  if (comboOpts) {
    if (typeof val === "number" && Number.isInteger(val) && !comboOpts.includes(val)) {
      if ("default" in opts && val === 0) return deepClone(opts.default);
      if (val >= 0 && val < comboOpts.length) return deepClone(comboOpts[val]);
    } else if (typeof val === "string" && !comboOpts.includes(val)) {
      for (const sep of [" — ", " - "]) {
        if (val.includes(sep)) {
          const prefixOpt = (val.split(sep, 1)[0] ?? "").trim();
          if (comboOpts.includes(prefixOpt)) return prefixOpt;
        }
      }
    }
  }
  return val;
}

export function compileUiToApi(
  uiGraph: Record<string, any>,
  objectInfo: Record<string, any> | null = null,
  unbypassIds?: Set<string>,
): { apiPrompt: Record<string, any>; warnings: string[] } {
  if (isApiPrompt(uiGraph)) {
    return { apiPrompt: deepClone(uiGraph), warnings: [] };
  }
  if (!isUiWorkflow(uiGraph)) {
    throw new Error("无效的工作流 JSON：既不是 UI 格式也不是 API 格式");
  }

  const objInfo = objectInfo ?? {};
  const { flatNodes, warnings } = flattenUiGraph(uiGraph, objInfo, unbypassIds);

  const setSources = new Map<string, [string, number]>();
  for (const node of Object.values(flatNodes)) {
    if (SET_NODE_CLASSES.has(node.class_type) && node.mode !== 2) {
      let varName = "";
      for (const [wk, v] of Object.entries(node.widgets)) {
        if ((!wk.startsWith("_") || wk === "_pos_0") && typeof v === "string" && v.trim()) {
          varName = v.trim();
          break;
        }
      }
      if (!varName && node.title) {
        varName = node.title.replace(/^Set_/, "").trim();
      }
      for (const slot of node.inputs) {
        if (slot._resolved_source && varName) {
          setSources.set(`${node.scope}\0${varName}`, slot._resolved_source);
          break;
        }
      }
    }
  }

  function lookupSetSource(scope: string, varName: string): [string, number] | null {
    let cur = scope;
    while (true) {
      const hit = setSources.get(`${cur}\0${varName}`);
      if (hit) return hit;
      if (!cur) break;
      const trimmed = cur.replace(/:+$/, "");
      const lastColon = trimmed.lastIndexOf(":");
      cur = lastColon >= 0 ? trimmed.slice(0, lastColon + 1) : "";
    }
    return null;
  }

  function resolveUpstream(
    originId: string,
    originSlot: number,
    expectedType: string | null = null,
    visited?: Set<string>,
  ): [boolean, any] {
    const seen = visited ?? new Set<string>();
    if (seen.has(originId) || !(originId in flatNodes)) return [false, null];
    const nextSeen = new Set(seen);
    nextSeen.add(originId);
    const onode = flatNodes[originId];
    if (!onode) return [false, null];
    const otype = onode.class_type;
    const omode = onode.mode;
    if (omode === 2) return [false, null];

    if (otype === "PrimitiveNode") {
      for (const [wk, wv] of Object.entries(onode.widgets)) {
        if (!wk.startsWith("_") || wk === "_pos_0") {
          const val = deepClone(wv);
          return [true, Array.isArray(val) ? { __value__: val } : val];
        }
      }
      return [false, null];
    }

    if (SET_NODE_CLASSES.has(otype) || REROUTE_CLASSES.has(otype)) {
      for (const slot of onode.inputs) {
        if (slot._resolved_source) {
          return resolveUpstream(slot._resolved_source[0], slot._resolved_source[1], expectedType, nextSeen);
        }
      }
      return [false, null];
    }

    if (GET_NODE_CLASSES.has(otype)) {
      let varName = "";
      for (const [wk, v] of Object.entries(onode.widgets)) {
        if ((!wk.startsWith("_") || wk === "_pos_0") && typeof v === "string" && v.trim()) {
          varName = v.trim();
          break;
        }
      }
      if (!varName && onode.title) {
        varName = onode.title.replace(/^Get_/, "").trim();
      }
      const srcRef = lookupSetSource(onode.scope, varName);
      if (srcRef) return resolveUpstream(srcRef[0], srcRef[1], expectedType, nextSeen);
      return [false, null];
    }

    if (omode === 4) {
      let targetType = expectedType ?? "";
      if (!targetType && originSlot >= 0 && originSlot < onode.outputs.length) {
        targetType = String(onode.outputs[originSlot]?.type ?? "");
      }
      let chosen: [string, number] | null = null;
      const inSlots = onode.inputs;
      if (originSlot >= 0 && originSlot < inSlots.length) {
        const sameSlot = inSlots[originSlot];
        if (
          sameSlot &&
          sameSlot._resolved_source &&
          isSlotTypeCompatible(String(sameSlot.type ?? ""), targetType)
        ) {
          chosen = sameSlot._resolved_source;
        }
      }
      if (!chosen) {
        for (const slot of inSlots) {
          if (slot._resolved_source && isSlotTypeCompatible(String(slot.type ?? ""), targetType)) {
            chosen = slot._resolved_source;
            break;
          }
        }
      }
      if (chosen) {
        return resolveUpstream(chosen[0], chosen[1], targetType || expectedType, nextSeen);
      }
      return [false, null];
    }

    if (Object.keys(objInfo).length > 0 && !(otype in objInfo)) {
      return [false, null];
    }
    return [true, [originId, originSlot]];
  }

  const apiPrompt: Record<string, any> = {};
  const hasObjInfo = Object.keys(objInfo).length > 0;

  for (const [nid, node] of Object.entries(flatNodes)) {
    if (node.mode === 2 || node.mode === 4) continue;
    const ctype = node.class_type;
    if (VIRTUAL_TYPES.has(ctype) || FRONTEND_IMPLICIT_CLASSES.has(ctype)) continue;
    if (hasObjInfo && !(ctype in objInfo)) {
      warnings.push(`节点「${ctype}」(${nid}) 未在当前 ComfyUI 中注册，已跳过`);
      continue;
    }

    const nodeInputSpec = hasObjInfo && isPlainObject(objInfo[ctype]?.input)
      ? objInfo[ctype].input
      : {};
    const rawWidgets: Record<string, any> = {};
    for (const [wk, wv] of Object.entries(node.widgets)) {
      if (!wk.startsWith("_") && !UI_ONLY_WIDGET_KEYS.has(wk)) {
        rawWidgets[wk] = wv;
      }
    }

    let reqSpec: Record<string, any> = {};
    let optSpec: Record<string, any> = {};
    let allowedKeys: Set<string> | null = null;
    if (Object.keys(nodeInputSpec).length > 0) {
      for (const secName of ["required", "optional"] as const) {
        const sec = nodeInputSpec[secName];
        if (!isPlainObject(sec)) continue;
        for (const [dk, dspec] of Object.entries(sec)) {
          if (Array.isArray(dspec) && dspec[0] === "COMFY_DYNAMICCOMBO_V3" && dk in rawWidgets) {
            rawWidgets[dk] = normalizeComboValue(rawWidgets[dk], dspec);
          }
        }
      }
      const expanded = expandClassInputs(nodeInputSpec, rawWidgets);
      reqSpec = expanded.reqOut;
      optSpec = expanded.optOut;
      allowedKeys = allowedWidgetKeys(reqSpec, optSpec, expanded.hiddenRaw);
    }

    const inputsDict: Record<string, any> = {};
    for (const [wk, wv] of Object.entries(rawWidgets)) {
      if (allowedKeys && !allowedKeys.has(wk)) continue;
      let val = deepClone(wv);
      const spec = reqSpec[wk] ?? optSpec[wk];
      val = normalizeComboValue(val, spec);
      if (Array.isArray(spec) && spec[0] === "CURVE") {
        if (!(isPlainObject(val) && "__type__" in val)) {
          val = { __type__: "CURVE", __value__: val };
        }
      } else if (Array.isArray(val)) {
        val = { __value__: val };
      }
      inputsDict[wk] = val;
    }

    for (const slot of node.inputs) {
      const sname = String(slot.name ?? "");
      const stype = String(slot.type ?? "") || null;
      const src = slot._resolved_source as [string, number] | null;
      if (src && sname) {
        const [okUp, resolved] = resolveUpstream(src[0], src[1], stype);
        if (okUp) inputsDict[sname] = resolved;
      }
    }

    for (const [rk, rspec] of Object.entries(reqSpec)) {
      if (!(rk in inputsDict) && Array.isArray(rspec) && rspec[0] === "IMAGECOMPARE") {
        inputsDict[rk] = { __value__: ["", ""] };
      }
    }

    if (node.widgets._seed_control === "randomize") {
      for (const skey of ["seed", "noise_seed", "seed_1", "种子值"]) {
        if (skey in inputsDict && !Array.isArray(inputsDict[skey])) {
          inputsDict[`__yoyo_randomize_${skey}`] = true;
        }
      }
    }

    apiPrompt[nid] = {
      class_type: ctype,
      inputs: inputsDict,
    };
  }

  return { apiPrompt, warnings };
}

function traceDownstreamSlots(
  apiPrompt: Record<string, any>,
  startNid: string,
  maxDepth = 4,
): Array<[string, string, string]> {
  const adj = new Map<string, Array<[string, string, string]>>();
  for (const [tid, tnode] of Object.entries(apiPrompt)) {
    if (!isPlainObject(tnode)) continue;
    const tcls = String(tnode.class_type ?? "");
    for (const [iname, ival] of Object.entries(tnode.inputs ?? {})) {
      if (Array.isArray(ival) && ival.length >= 2) {
        const src = String(ival[0]);
        if (!adj.has(src)) adj.set(src, []);
        adj.get(src)!.push([tid, tcls, iname]);
      }
    }
  }
  const hits: Array<[string, string, string]> = [];
  const visited = new Set([startNid]);
  let frontier = [startNid];
  for (let d = 0; d < maxDepth; d++) {
    const nextFrontier: string[] = [];
    for (const cur of frontier) {
      for (const item of adj.get(cur) ?? []) {
        hits.push(item);
        if (!visited.has(item[0])) {
          visited.add(item[0]);
          nextFrontier.push(item[0]);
        }
      }
    }
    if (nextFrontier.length === 0) break;
    frontier = nextFrontier;
  }
  return hits;
}

function isMediaLoader(
  ctype: string,
  inputs: Record<string, any>,
  objectInfo: Record<string, any>,
): "image" | "video" | "audio" | "media" | null {
  if (IMAGE_UPLOAD_CLASSES.has(ctype) || ctype === "YoYoLiteInputImage" || ctype === "YoYoInputImage") {
    return "image";
  }
  if (VIDEO_UPLOAD_CLASSES.has(ctype)) return "video";
  if (AUDIO_UPLOAD_CLASSES.has(ctype)) return "audio";
  if (ctype === "YoYoLiteInputMedia" || ctype === "YoYoInputMedia") return "media";
  const inpSpec = objectInfo[ctype]?.input ?? {};
  for (const sec of ["required", "optional"] as const) {
    for (const v of Object.values(inpSpec[sec] ?? {})) {
      const opts = specOpts(v);
      if (opts.image_upload) return "image";
      if (opts.video_upload) return "video";
      if (opts.audio_upload) return "audio";
    }
  }
  if (ctype.includes("LoadImage") && "image" in inputs) return "image";
  if (ctype.includes("LoadVideo") && ("file" in inputs || "video" in inputs)) return "video";
  if (ctype.includes("LoadAudio") && "audio" in inputs) return "audio";
  return null;
}

function mediaWidgetKey(_ctype: string, inputs: Record<string, any>, mediaKind: string): string {
  if (mediaKind === "image") return "image";
  if (mediaKind === "video") {
    if ("file" in inputs) return "file";
    if ("video" in inputs) return "video";
    return "file";
  }
  if (mediaKind === "audio") return "audio";
  return "path";
}

function checkInputFileExists(filename: unknown): boolean {
  if (typeof filename !== "string" || !filename.trim()) return false;
  let clean = filename.trim();
  if (clean.endsWith(" [input]")) clean = clean.slice(0, -8).trim();
  const wfDir = readComfyUiConfig().workflowsDir;
  if (!wfDir) return true; // Cannot verify remotely/without dir; don't show false missingFile
  // Derive <ComfyUI>/input from <ComfyUI>/user/default/workflows if possible
  const comfyInput = resolve(wfDir, "..", "..", "..", "input", clean);
  return existsSync(comfyInput);
}

function classifyTextRole(
  nid: string,
  iname: string,
  title: string,
  apiPrompt: Record<string, any>,
): [string, string, boolean] {
  const lowerIn = iname.toLowerCase();
  const lowerTitle = title.toLowerCase();
  const shortTitle =
    title && title.length <= 18 && !lowerTitle.startsWith("text encode") ? title : "";

  if (lowerIn.includes("system") || lowerTitle.includes("system") || title.includes("系统")) {
    return ["system_prompt", shortTitle || "系统提示词", true];
  }
  if (
    lowerIn.includes("negative") ||
    lowerIn.includes("neg") ||
    title.includes("负向") ||
    title.includes("负面") ||
    title.includes("反向")
  ) {
    return ["negative_prompt", "负向提示词", false];
  }
  if (lowerIn === "tags") return ["prompt", "风格标签 (tags)", false];
  if (lowerIn === "lyrics") return ["lyrics", "歌词 (lyrics)", false];

  const downstream = traceDownstreamSlots(apiPrompt, nid, 4);
  for (const [, , tin] of downstream) {
    const tinL = tin.toLowerCase();
    if (tinL.includes("negative")) return ["negative_prompt", "负向提示词", false];
    if (tinL.includes("system")) return ["system_prompt", shortTitle || "系统提示词", true];
    if (tinL.includes("positive") || ["prompt", "text", "user_prompt"].includes(tinL)) {
      return ["prompt", shortTitle || "正向提示词", false];
    }
  }
  if (lowerIn.includes("prompt") || lowerIn.includes("positive") || title.includes("提示")) {
    return ["prompt", shortTitle || "正向提示词", false];
  }
  return ["text", shortTitle || iname, false];
}

function makeUniqueName(base: string, used: Set<string>): string {
  const clean = base.trim() || "参数";
  if (!used.has(clean)) {
    used.add(clean);
    return clean;
  }
  let idx = 2;
  while (used.has(`${clean} ${idx}`)) idx++;
  const cand = `${clean} ${idx}`;
  used.add(cand);
  return cand;
}

function cleanNumericValue(val: any): any {
  if (typeof val !== "number" || !Number.isFinite(val)) return val;
  const nearestInt = Math.round(val);
  if (Math.abs(val - nearestInt) < 1e-6) return nearestInt;
  return Math.round(val * 10000) / 10000;
}

function extractNumericConstraints(
  ctype: string,
  iname: string,
  objInfo: Record<string, any>,
  liveInputs: Record<string, any> = {},
): Record<string, number> {
  const inpSpec = objInfo[ctype]?.input ?? {};
  const { reqOut, optOut } = expandClassInputs(inpSpec, liveInputs);
  for (const secMap of [reqOut, optOut]) {
    const field = secMap[iname];
    if (Array.isArray(field) && field.length > 1 && isPlainObject(field[1])) {
      const opts = field[1];
      const out: Record<string, number> = {};
      for (const key of ["step", "min", "max"] as const) {
        const raw = opts[key];
        if (typeof raw === "number" && Number.isFinite(raw)) {
          const cleaned = cleanNumericValue(raw);
          if ((key === "min" || key === "max") && Math.abs(cleaned) >= 1e12) continue;
          if (key === "step" && cleaned <= 0) continue;
          out[key] = cleaned;
        }
      }
      return out;
    }
  }
  return {};
}

export function parseWorkflowPorts(apiGraph: Record<string, any>): {
  ports: WorkflowPort[];
  outputs: WorkflowOutput[];
} {
  const ports: WorkflowPort[] = [];
  const outputs: WorkflowOutput[] = [];
  const seenPorts = new Set<string>();
  const seenOutputs = new Set<string>();

  for (const nodeId of Object.keys(apiGraph).sort(cmpNodeId)) {
    const node = apiGraph[nodeId];
    if (!isPlainObject(node)) continue;
    const ctype = String(node.class_type ?? "");
    const inputs = isPlainObject(node.inputs) ? node.inputs : {};
    if (ctype in PORT_KIND_BY_CLASS) {
      const rawName = String(inputs.name ?? "").trim();
      if (!rawName) throw new Error(`节点 ${nodeId}（${ctype}）缺少端口名 name`);
      if (seenPorts.has(rawName)) {
        throw new Error(`工作流中存在重复的输入端口名「${rawName}」，请修改后重新发布`);
      }
      seenPorts.add(rawName);
      const kind = PORT_KIND_BY_CLASS[ctype]!;
      ports.push({
        key: rawName,
        name: rawName,
        kind,
        role: kind,
        nodeId,
        targets: [
          {
            nodeId,
            input:
              kind === "image"
                ? "image"
                : kind === "media"
                  ? "path"
                  : kind === "text"
                    ? "text"
                    : "value",
          },
        ],
      });
    } else if (OUTPUT_MARKER_CLASSES.has(ctype)) {
      const rawName = String(inputs.name ?? "输出").trim() || "输出";
      if (seenOutputs.has(rawName)) {
        throw new Error(`工作流中存在重复的输出端口名「${rawName}」，请修改后重新发布`);
      }
      seenOutputs.add(rawName);
      outputs.push({
        nodeId,
        name: rawName,
        classType: ctype,
        kind: "any",
        isSaveNode: true,
        defaultEnabled: true,
      });
    }
  }

  if (ports.length === 0 && outputs.length === 0) {
    throw new Error("请先放置 YoYo 输入/输出节点（YoYoLiteInput* / YoYoLiteOutput）");
  }
  return { ports, outputs };
}

export type WorkflowPortTarget = {
  nodeId: string;
  input: string;
  jsonPath?: string;
};

export type WorkflowPort = {
  key: string;
  name: string;
  kind: "image" | "video" | "audio" | "media" | "text" | "number" | "select";
  role: string;
  nodeId: string;
  targets: WorkflowPortTarget[];
  defaultValue?: any;
  optional?: boolean;
  bypassed?: boolean;
  missingFile?: boolean;
  advanced?: boolean;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: any[];
};

export type WorkflowOutput = {
  nodeId: string;
  name: string;
  classType: string;
  kind: string;
  isSaveNode: boolean;
  defaultEnabled: boolean;
};

export type AnalyzedWorkflow = {
  api: Record<string, any>;
  ports: WorkflowPort[];
  outputs: WorkflowOutput[];
  warnings: string[];
  hasMarkers: boolean;
};

export function validateCompiledPrompt(
  apiPrompt: Record<string, any>,
  objectInfo: Record<string, any> | null = null,
): Array<{ node_id: string; class_type: string; kind: string; input?: string; message: string }> {
  const objInfo = objectInfo ?? {};
  if (Object.keys(objInfo).length === 0 || Object.keys(apiPrompt).length === 0) return [];

  const roots: string[] = [];
  for (const [nid, node] of Object.entries(apiPrompt)) {
    if (!isPlainObject(node)) continue;
    const ctype = String(node.class_type ?? "");
    if (objInfo[ctype]?.output_node) roots.push(nid);
  }
  if (roots.length === 0) {
    for (const [nid, n] of Object.entries(apiPrompt)) {
      if (isPlainObject(n)) roots.push(nid);
    }
  }

  const reachable = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (reachable.has(cur) || !(cur in apiPrompt)) continue;
    reachable.add(cur);
    const node = apiPrompt[cur];
    if (!isPlainObject(node)) continue;
    for (const val of Object.values(node.inputs ?? {})) {
      if (Array.isArray(val) && val.length === 2 && String(val[0]) in apiPrompt) {
        stack.push(String(val[0]));
      }
    }
  }

  const errors: Array<{ node_id: string; class_type: string; kind: string; input?: string; message: string }> = [];
  for (const nid of [...reachable].sort(cmpNodeId)) {
    const node = apiPrompt[nid];
    if (!isPlainObject(node)) continue;
    const ctype = String(node.class_type ?? "");
    if (!(ctype in objInfo)) {
      errors.push({
        node_id: nid,
        class_type: ctype,
        kind: "missing_node_type",
        message: `节点类型「${ctype}」(${nid}) 未注册`,
      });
      continue;
    }
    const inputs = isPlainObject(node.inputs) ? node.inputs : {};
    const { reqOut, optOut } = expandClassInputs(objInfo[ctype]?.input ?? {}, inputs);
    for (const rk of Object.keys(reqOut)) {
      if (!(rk in inputs)) {
        errors.push({
          node_id: nid,
          class_type: ctype,
          kind: "missing_required_input",
          input: rk,
          message: `节点「${ctype}」(${nid}) 缺少必填输入「${rk}」`,
        });
      }
    }
    for (const [k, v] of Object.entries(inputs)) {
      if (k.startsWith("__yoyo_")) continue;
      const spec = reqOut[k] ?? optOut[k];
      if (Array.isArray(v) && v.length === 2) {
        const srcId = String(v[0]);
        const srcSlot = v[1];
        if (!(srcId in apiPrompt)) {
          errors.push({
            node_id: nid,
            class_type: ctype,
            kind: "broken_link",
            input: k,
            message: `节点「${ctype}」(${nid}) 输入「${k}」上游节点 ${srcId} 不存在`,
          });
          continue;
        }
        const srcCtype = String(apiPrompt[srcId]?.class_type ?? "");
        const srcOuts: any[] = objInfo[srcCtype]?.output ?? [];
        if (typeof srcSlot === "number" && srcSlot >= 0 && srcSlot < srcOuts.length && Array.isArray(spec) && spec.length > 0) {
          const tgtType = typeof spec[0] === "string" ? spec[0] : "COMBO";
          const srcType = String(srcOuts[srcSlot] ?? "");
          if (!isSlotTypeCompatible(srcType, tgtType)) {
            errors.push({
              node_id: nid,
              class_type: ctype,
              kind: "type_mismatch",
              input: k,
              message: `节点「${ctype}」(${nid}) 输入「${k}」类型不匹配 (${srcType} -> ${tgtType})`,
            });
          }
        }
      }
    }
  }
  return errors;
}

export async function analyzeWorkflow(
  workflowJson: Record<string, any>,
  objectInfo?: Record<string, any> | null,
): Promise<AnalyzedWorkflow> {
  const objInfo = objectInfo ?? (await getComfyObjectInfo()) ?? {};
  let apiPrompt: Record<string, any>;
  let flatNodes: Record<string, FlatNode>;
  let warnings: string[] = [];

  if (isApiPrompt(workflowJson)) {
    apiPrompt = deepClone(workflowJson);
    flatNodes = {};
    for (const [nid, n] of Object.entries(apiPrompt)) {
      if (!isPlainObject(n)) continue;
      flatNodes[nid] = {
        id: nid,
        class_type: String(n.class_type ?? ""),
        title: String(n._meta?.title ?? ""),
        mode: 0,
        scope: "",
        inputs: [],
        outputs: [],
        widgets: deepClone(n.inputs ?? {}),
      };
    }
  } else if (isUiWorkflow(workflowJson)) {
    const flat = flattenUiGraph(workflowJson, objInfo);
    flatNodes = flat.flatNodes;
    warnings = [...flat.warnings];
    const compiled = compileUiToApi(workflowJson, objInfo);
    apiPrompt = compiled.apiPrompt;
    for (const w of compiled.warnings) {
      if (!warnings.includes(w)) warnings.push(w);
    }
  } else {
    throw new Error("不支持的工作流格式");
  }

  const bypassedLoaderIds = new Set<string>();
  for (const [nid, fn] of Object.entries(flatNodes)) {
    if (fn.mode === 4 && isMediaLoader(fn.class_type, fn.widgets, objInfo) !== null) {
      bypassedLoaderIds.add(nid);
    }
  }
  const extendedApi =
    bypassedLoaderIds.size > 0 && isUiWorkflow(workflowJson)
      ? compileUiToApi(workflowJson, objInfo, bypassedLoaderIds).apiPrompt
      : apiPrompt;

  const hasYoyoMarkers = Object.values(apiPrompt).some(
    (n) =>
      isPlainObject(n) &&
      (String(n.class_type ?? "").startsWith("YoYoLiteInput") ||
        String(n.class_type ?? "").startsWith("YoYoInput") ||
        OUTPUT_MARKER_CLASSES.has(String(n.class_type ?? ""))),
  );
  if (hasYoyoMarkers) {
    const ports: WorkflowPort[] = [];
    const outputs: WorkflowOutput[] = [];
    const usedInputNames = new Set<string>();
    const usedOutNames = new Set<string>();
    const sortedIds = Object.keys(apiPrompt).sort((a, b) => a.length - b.length || a.localeCompare(b));

    for (const nodeId of sortedIds) {
      const node = apiPrompt[nodeId];
      if (!isPlainObject(node)) continue;
      const ctype = String(node.class_type ?? "");
      const inputs = isPlainObject(node.inputs) ? node.inputs : {};
      const pkind = PORT_KIND_BY_CLASS[ctype];
      if (pkind) {
        const defaultLabel =
          pkind === "image" ? "参考图" : pkind === "media" ? "媒体文件" : pkind === "text" ? "提示词" : "数值";
        const rawName = String(inputs.name ?? defaultLabel).trim() || defaultLabel;
        const pname = makeUniqueName(rawName, usedInputNames);
        const tkey = pkind === "image" ? "image" : pkind === "media" ? "path" : pkind === "text" ? "text" : "value";
        let prole: string = pkind;
        if (pkind === "text") {
          const rawRole = String(inputs.role ?? "").trim().toLowerCase();
          if (rawRole === "prompt" || rawRole === "negative" || rawRole === "text") {
            prole = rawRole;
          } else if (/(负|反向|neg)/i.test(rawName)) {
            prole = "negative";
          } else {
            prole = "prompt";
          }
        }
        const entry: WorkflowPort = {
          name: pname,
          key: pname,
          kind: pkind,
          role: prole,
          nodeId: String(nodeId),
          targets: [{ nodeId: String(nodeId), input: tkey }],
        };
        if (inputs[tkey] !== undefined && inputs[tkey] !== null && inputs[tkey] !== "") {
          entry.defaultValue = inputs[tkey];
        }
        ports.push(entry);
      } else if (OUTPUT_MARKER_CLASSES.has(ctype)) {
        const rawName = String(inputs.name ?? "输出").trim() || "输出";
        const oname = makeUniqueName(rawName, usedOutNames);
        outputs.push({
          nodeId: String(nodeId),
          name: oname,
          classType: ctype || "YoYoLiteOutput",
          kind: "any",
          isSaveNode: true,
          defaultEnabled: true,
        });
      }
    }
    return { api: apiPrompt, ports, outputs, warnings, hasMarkers: true };
  }

  const ports: WorkflowPort[] = [];
  const usedNames = new Set<string>();
  const paramBuckets = new Map<string, WorkflowPort>();

  function addParamPort(
    role: string,
    label: string,
    kind: WorkflowPort["kind"],
    nid: string,
    iname: string,
    val: any,
    opts?: { advanced?: boolean; unit?: string; options?: any[] },
  ) {
    const singletonRoles = new Set(["width", "height", "steps", "cfg", "denoise", "seed", "fps", "duration"]);
    const bucketKey = singletonRoles.has(role) ? role : `${nid}.${iname}`;
    const existing = paramBuckets.get(bucketKey);
    if (existing) {
      existing.targets.push({ nodeId: nid, input: iname });
      return;
    }
    const pname = makeUniqueName(label, usedNames);
    const cleanVal = kind === "number" ? cleanNumericValue(val) : val;
    const entry: WorkflowPort = {
      key: `${nid}.${iname}`,
      name: pname,
      kind,
      role,
      nodeId: nid,
      targets: [{ nodeId: nid, input: iname }],
      defaultValue: cleanVal,
      optional: true,
      bypassed: false,
      advanced: opts?.advanced ?? false,
    };
    if (kind === "number") {
      const nodeCtype = String(extendedApi[nid]?.class_type ?? "");
      const nodeInputs = extendedApi[nid]?.inputs ?? {};
      Object.assign(entry, extractNumericConstraints(nodeCtype, iname, objInfo, nodeInputs));
    }
    if (opts?.unit) entry.unit = opts.unit;
    if (opts?.options) entry.options = opts.options;
    paramBuckets.set(bucketKey, entry);
  }

  let refImgIdx = 0;
  for (const nid of Object.keys(extendedApi).sort(cmpNodeId)) {
    const node = extendedApi[nid];
    if (!isPlainObject(node)) continue;
    const ctype = String(node.class_type ?? "");
    const inputs = isPlainObject(node.inputs) ? node.inputs : {};
    const title = String(flatNodes[nid]?.title ?? "").trim();
    const isBypassed = bypassedLoaderIds.has(nid);

    const mediaKind = isMediaLoader(ctype, inputs, objInfo);
    if (mediaKind) {
      if (isBypassed) {
        const activeIds = new Set(Object.keys(apiPrompt));
        const seenFwd = new Set([nid]);
        const fwdQueue = [nid];
        let reachesActive = false;
        while (fwdQueue.length > 0 && !reachesActive) {
          const cur = fwdQueue.pop()!;
          for (const [candId, candNode] of Object.entries(extendedApi)) {
            if (seenFwd.has(candId) || !isPlainObject(candNode)) continue;
            const candInps = candNode.inputs;
            if (!isPlainObject(candInps)) continue;
            if (Object.values(candInps).some((v) => Array.isArray(v) && v.length >= 2 && String(v[0]) === cur)) {
              if (activeIds.has(candId)) {
                reachesActive = true;
                break;
              }
              seenFwd.add(candId);
              fwdQueue.push(candId);
            }
          }
        }
        if (!reachesActive) continue;
      }

      const wkey = mediaWidgetKey(ctype, inputs, mediaKind);
      const defaultFile = inputs[wkey] ?? "";
      const defaultStr = String(defaultFile ?? "").trim();
      const isEmptySentinel = ["", "无", "none", "null", "空"].includes(defaultStr.toLowerCase());
      const missing = isEmptySentinel ? false : !checkInputFileExists(defaultStr);

      let role: string = mediaKind;
      let label = title;
      if (mediaKind === "image") {
        const downstream = traceDownstreamSlots(extendedApi, nid, 3);
        const dSlots = downstream.map(([, , tin]) => tin.toLowerCase());
        const isRefSlot = dSlots.some(
          (s) => s.startsWith("ref_image") || s.startsWith("images.image") || s.startsWith("image_"),
        );
        const isFirst = dSlots.some((s) => ["first_frame", "start_image", "image_start"].includes(s));
        const isLast = dSlots.some((s) => ["last_frame", "end_image", "image_end"].includes(s));
        if (isRefSlot && !isFirst && !isLast) {
          refImgIdx++;
          role = "reference_image";
          label = `参考图 ${refImgIdx}`;
        } else if (isFirst) {
          role = "first_frame";
          label = "首帧输入";
        } else if (isLast) {
          role = "last_frame";
          label = "尾帧输入";
        } else if (dSlots.includes("mask")) {
          role = "mask";
          label = title || "蒙版图";
        } else {
          refImgIdx++;
          role = "reference_image";
          const cleanTitle =
            title &&
            !["load image", "加载图像"].includes(title.toLowerCase()) &&
            !title.includes("首帧") &&
            !title.includes("尾帧")
              ? title
              : "";
          label = cleanTitle || `参考图 ${refImgIdx}`;
        }
      } else if (mediaKind === "video") {
        label = title || "输入视频";
      } else if (mediaKind === "audio") {
        label = title || "输入音频";
      }

      const pname = makeUniqueName(label, usedNames);
      ports.push({
        key: `${nid}.${wkey}`,
        name: pname,
        kind: mediaKind,
        role,
        nodeId: nid,
        targets: [{ nodeId: nid, input: wkey }],
        defaultValue: defaultFile,
        optional: isBypassed,
        bypassed: isBypassed,
        missingFile: missing,
        advanced: false,
      });
      continue;
    }

    if ((ctype === "IdeogramLayoutStudio" || ctype === "MOSSImageLayoutStudio") && "state_json" in inputs) {
      let highLevel = "";
      const rawState = inputs.state_json;
      if (typeof rawState === "string" && rawState.trim()) {
        try {
          const parsed = JSON.parse(rawState);
          if (isPlainObject(parsed)) highLevel = String(parsed.high_level_description ?? "");
        } catch {
          // ignore
        }
      } else if (isPlainObject(rawState)) {
        highLevel = String(rawState.high_level_description ?? "");
      }
      const pname = makeUniqueName("编辑描述 (布局工作台)", usedNames);
      ports.push({
        key: `${nid}.state_json#high_level_description`,
        name: pname,
        kind: "text",
        role: "prompt",
        nodeId: nid,
        targets: [{ nodeId: nid, input: "state_json", jsonPath: "high_level_description" }],
        defaultValue: highLevel,
        optional: true,
        bypassed: isBypassed,
        advanced: false,
      });
      warnings.push("工作流包含交互式布局工作台节点，如需拖拽布局框请在 ComfyUI 中编辑");
    }

    if (ctype === "ResolutionSelector") {
      const arVal = inputs.aspect_ratio ?? "16:9 (Widescreen)";
      const mpVal = inputs.megapixels ?? 1.0;
      let arOpts: any[] = objInfo.ResolutionSelector?.input?.required?.aspect_ratio?.[0];
      if (!Array.isArray(arOpts) || arOpts.length === 0) arOpts = [...DEFAULT_ASPECT_RATIOS];
      else arOpts = [...arOpts];
      if (typeof arVal === "string" && !arOpts.includes(arVal)) arOpts.unshift(arVal);
      addParamPort("aspect_ratio", "宽高比", "select", nid, "aspect_ratio", arVal, { options: arOpts });
      addParamPort("megapixels", "分辨率 (MP)", "number", nid, "megapixels", mpVal);
      continue;
    }

    for (const [iname, ival] of Object.entries(inputs)) {
      if (iname.startsWith("__yoyo_") || Array.isArray(ival)) continue;
      const lowerIn = iname.toLowerCase();

      if (
        typeof ival === "string" &&
        (PURE_VALUE_CLASSES.has(ctype) ||
          ["prompt", "negative_prompt", "text", "value", "tags", "lyrics", "system_prompt", "user_prompt"].includes(lowerIn))
      ) {
        if (
          ["filename_prefix", "exact_name", "output_dir", "trigger_separator", "loras"].includes(lowerIn) ||
          ctype.endsWith("Loader")
        ) {
          continue;
        }
        if (ctype.toLowerCase().includes("regex") || ctype.toLowerCase().includes("format") || ctype.toLowerCase().includes("replace")) {
          continue;
        }
        if (lowerIn === "value" && ctype !== "PrimitiveString" && ctype !== "PrimitiveStringMultiline") {
          continue;
        }
        if (traceDownstreamSlots(extendedApi, nid, 1).length === 0) continue;
        const [role, label, adv] = classifyTextRole(nid, iname, title, extendedApi);
        const pname = makeUniqueName(label, usedNames);
        ports.push({
          key: `${nid}.${iname}`,
          name: pname,
          kind: "text",
          role,
          nodeId: nid,
          targets: [{ nodeId: nid, input: iname }],
          defaultValue: ival,
          optional: true,
          bypassed: false,
          advanced: adv,
        });
        continue;
      }

      if (typeof ival === "number") {
        const isInternalMaskSize =
          ctype === "SolidMask" ||
          ctype === "EmptyImage" ||
          ctype === "ImagePadForOutpaint" ||
          (ctype.toLowerCase().includes("mask") && ctype !== "ImageAndMaskPreview");
        if (["width", "latent_width", "resize_width", "width_1"].includes(lowerIn)) {
          if (!isInternalMaskSize) addParamPort("width", "宽度", "number", nid, iname, ival);
        } else if (["height", "latent_height", "resize_height", "height_1"].includes(lowerIn)) {
          if (!isInternalMaskSize) addParamPort("height", "高度", "number", nid, iname, ival);
        } else if (["seed", "noise_seed", "seed_1", "种子值"].includes(lowerIn)) {
          addParamPort("seed", "随机种子", "number", nid, iname, ival);
        } else if (lowerIn === "steps") {
          addParamPort("steps", "步数", "number", nid, iname, ival);
        } else if (lowerIn === "cfg" || lowerIn === "cfg_scale") {
          addParamPort("cfg", "CFG 引导", "number", nid, iname, ival, { advanced: true });
        } else if (lowerIn === "denoise" || lowerIn === "detail") {
          addParamPort("denoise", "重绘幅度", "number", nid, iname, ival);
        } else if (lowerIn === "duration" || lowerIn === "length") {
          const unit = lowerIn === "duration" ? "sec" : "frames";
          addParamPort("duration", unit === "sec" ? "时长" : "总帧数", "number", nid, iname, ival, { unit });
        } else if (["fps", "frame_rate", "preview_fps"].includes(lowerIn)) {
          addParamPort("fps", "帧率 (FPS)", "number", nid, iname, ival, { advanced: true });
        } else if (["PrimitiveInt", "PrimitiveFloat", "Float"].includes(ctype) && lowerIn === "value") {
          const dsSlots = traceDownstreamSlots(extendedApi, nid, 3);
          const dsNames = new Set(dsSlots.map(([, , tin]) => tin.toLowerCase()));
          const tL = title.toLowerCase();
          if (tL.includes("duration") || title.includes("时长") || dsNames.has("length") || dsNames.has("duration")) {
            addParamPort("duration", "时长（秒）", "number", nid, iname, ival, { unit: "sec" });
          } else if (tL.includes("width") || title.includes("宽") || dsNames.has("width")) {
            addParamPort("width", "宽度", "number", nid, iname, ival);
          } else if (tL.includes("height") || title.includes("高") || dsNames.has("height")) {
            addParamPort("height", "高度", "number", nid, iname, ival);
          } else if (tL.includes("steps") || title.includes("步数") || dsNames.has("steps")) {
            addParamPort("steps", "步数", "number", nid, iname, ival);
          } else if (tL.includes("fps") || dsNames.has("fps") || dsNames.has("frame_rate")) {
            addParamPort("fps", "帧率 (FPS)", "number", nid, iname, ival, { advanced: true });
          } else {
            addParamPort("param", title || `${ctype} (${nid})`, "number", nid, iname, ival, { advanced: true });
          }
        }
      }
    }
  }

  const rolePriority: Record<string, number> = {
    first_frame: 10,
    last_frame: 11,
    mask: 12,
    reference_image: 13,
    video: 14,
    audio: 15,
    prompt: 20,
    lyrics: 21,
    negative_prompt: 22,
    text: 23,
    aspect_ratio: 28,
    megapixels: 29,
    width: 30,
    height: 31,
    steps: 32,
    denoise: 33,
    duration: 34,
    seed: 35,
    cfg: 36,
    fps: 37,
    system_prompt: 80,
    param: 90,
  };
  ports.push(...paramBuckets.values());
  ports.sort((a, b) => {
    const advA = a.advanced ? 1 : 0;
    const advB = b.advanced ? 1 : 0;
    if (advA !== advB) return advA - advB;
    const pA = rolePriority[a.role] ?? 50;
    const pB = rolePriority[b.role] ?? 50;
    if (pA !== pB) return pA - pB;
    return a.name.localeCompare(b.name);
  });

  const rawOutputs: Array<Omit<WorkflowOutput, "defaultEnabled">> = [];
  for (const nid of Object.keys(apiPrompt).sort(cmpNodeId)) {
    const node = apiPrompt[nid];
    if (!isPlainObject(node)) continue;
    const ctype = String(node.class_type ?? "");
    const title = String(flatNodes[nid]?.title ?? "").trim();
    const inputs = isPlainObject(node.inputs) ? node.inputs : {};
    const isOutputNode = Boolean(objInfo[ctype]?.output_node);

    if (SAVE_IMAGE_CLASSES.has(ctype)) {
      rawOutputs.push({ nodeId: nid, name: title || "保存图片", classType: ctype, kind: "image", isSaveNode: true });
    } else if (PREVIEW_IMAGE_CLASSES.has(ctype)) {
      rawOutputs.push({ nodeId: nid, name: title || "预览图片", classType: ctype, kind: "image", isSaveNode: false });
    } else if (SAVE_VIDEO_CLASSES.has(ctype)) {
      const isSave = ctype === "SaveVideo" || Boolean(inputs.save_output ?? true);
      rawOutputs.push({ nodeId: nid, name: title || "输出视频", classType: ctype, kind: "video", isSaveNode: isSave });
    } else if (SAVE_AUDIO_CLASSES.has(ctype)) {
      rawOutputs.push({ nodeId: nid, name: title || "保存音频", classType: ctype, kind: "audio", isSaveNode: true });
    } else if (PREVIEW_AUDIO_CLASSES.has(ctype)) {
      rawOutputs.push({ nodeId: nid, name: title || "预览音频", classType: ctype, kind: "audio", isSaveNode: false });
    } else if (PREVIEW_TEXT_CLASSES.has(ctype)) {
      rawOutputs.push({ nodeId: nid, name: title || "文本输出", classType: ctype, kind: "text", isSaveNode: false });
    } else if (isOutputNode && !SET_NODE_CLASSES.has(ctype) && !FRONTEND_IMPLICIT_CLASSES.has(ctype)) {
      rawOutputs.push({
        nodeId: nid,
        name: title || ctype,
        classType: ctype,
        kind: "any",
        isSaveNode: ctype.toLowerCase().includes("save"),
      });
    }
  }

  const hasSave = rawOutputs.some((o) => o.isSaveNode);
  const outputs: WorkflowOutput[] = rawOutputs.map((o) => ({
    ...o,
    defaultEnabled: hasSave ? o.isSaveNode : true,
  }));

  if (outputs.length === 0) {
    warnings.push("未检测到输出节点（请确认工作流包含 SaveImage/SaveVideo/PreviewImage 或 YoYoLiteOutput）");
  }

  for (const verr of validateCompiledPrompt(apiPrompt, objInfo)) {
    if (verr.message && !warnings.includes(verr.message)) {
      warnings.push(verr.message);
    }
  }

  return { api: apiPrompt, ports, outputs, warnings, hasMarkers: false };
}

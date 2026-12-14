import { useCallback, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { fileToBase64 } from "@hatch/space-sdk/client";
import { api } from "../api";
import type { AngleParams } from "../components/AngleDialog";
import type { EditorDialogState } from "../components/AppDialogs";
import type { CropRect } from "../components/CropDialog";
import { downloadMediaFile } from "../components/download-media";
import type { ToolbarHandlers } from "../components/HoverToolbar";
import type { MaskSavePayload } from "../components/MaskDialog";
import { maskCardSizeForAspect, parseGenSize } from "../components/mask-helpers";
import type { SplitParams } from "../components/SplitDialog";
import type { UpscaleParams } from "../components/UpscaleDialog";
import { isToolNodeType } from "../node-utils";
import { NODE_TYPE_LABEL, type CanvasEdge, type CanvasNode, type NodeDraft } from "../types";
import { newId, NODE_DEFAULTS } from "./use-node-ops";

export function useToolbarActions(opts: {
  projectIdRef: MutableRefObject<string | null>;
  nodesRef: MutableRefObject<CanvasNode[]>;
  edgesRef: MutableRefObject<CanvasEdge[]>;
  inFlightRunsRef: MutableRefObject<Set<string>>;
  toolbarUploadRef: RefObject<HTMLInputElement | null>;
  toolbarUploadTargetRef: MutableRefObject<string | null>;
  detailEditorRef: RefObject<HTMLDivElement | null>;
  queryClient: QueryClient;
  setNodes: Dispatch<SetStateAction<CanvasNode[]>>;
  setInfoNode: (n: CanvasNode | null) => void;
  setEditorDialog: (d: EditorDialogState) => void;
  setPanelFlash: (v: boolean) => void;
  markGenBusy: (id: string, busy: boolean) => void;
  markDirectGen: (id: string, busy: boolean) => void;
  showToast: (msg: string) => void;
  updateSelectedIds: (next: Set<string>) => void;
  deleteNodes: (ids: Set<string>) => void;
  ungroupSelection: () => void;
  updateNode: (id: string, patch: Partial<CanvasNode>) => void;
  buildNode: (draft: NodeDraft) => CanvasNode | null;
  applyGraph: (nextNodes: CanvasNode[], nextEdges: CanvasEdge[]) => void;
  createGeneratorNode: (
    source: CanvasNode,
    prompt: string,
    title: string,
    extraRefs?: CanvasNode[],
    ratio?: string,
  ) => CanvasNode | null;
  flushSave: () => Promise<void>;
  refreshGraphFromServer: () => Promise<void>;
  openNodePreview: (node: CanvasNode) => void;
  runTool: (node: CanvasNode) => Promise<void>;
  runGeneration: (node: CanvasNode) => Promise<void>;
  approveNodeMutate: (node: CanvasNode) => void;
  beginRunFeedback: (nodeId: string, label: string) => void;
  settleRunFeedback: (nodeId: string, status: "done" | "failed") => void;
}) {
  const {
    projectIdRef,
    nodesRef,
    edgesRef,
    inFlightRunsRef,
    toolbarUploadRef,
    toolbarUploadTargetRef,
    detailEditorRef,
    queryClient,
    setNodes,
    setInfoNode,
    setEditorDialog,
    setPanelFlash,
    markGenBusy,
    markDirectGen,
    showToast,
    updateSelectedIds,
    deleteNodes,
    ungroupSelection,
    updateNode,
    buildNode,
    applyGraph,
    createGeneratorNode,
    flushSave,
    refreshGraphFromServer,
    openNodePreview,
    runTool,
    runGeneration,
    approveNodeMutate,
    beginRunFeedback,
    settleRunFeedback,
  } = opts;

  const runEditorOp = useCallback(
    async <T extends { status: string; error?: string | null }>(
      node: CanvasNode,
      label: string,
      task: () => Promise<T>,
      onDone: (res: T) => string,
    ) => {
      setEditorDialog(null);
      markGenBusy(node.id, true);
      try {
        const res = await task();
        if (res.status === "done") showToast(onDone(res));
        else showToast(`${label}失败：${res.error ?? "未知原因"}`);
      } catch {
        showToast(`${label}请求失败，请稍后重试`);
      } finally {
        markGenBusy(node.id, false);
        void refreshGraphFromServer();
      }
    },
    [markGenBusy, refreshGraphFromServer, setEditorDialog, showToast],
  );

  const toolbarHandlers: ToolbarHandlers = {
    onInfo: (node) => setInfoNode(node),
    onDelete: (node) => deleteNodes(new Set([node.id])),
    onRetry: (node) => {
      if (isToolNodeType(node.type)) void runTool(node);
      else void runGeneration(node);
    },
    onApproveAsset: (node) => approveNodeMutate(node),
    onDownload: (node) => {
      void (async () => {
        const url = node.mediaUrl;
        if (!url) {
          showToast("这个节点还没有可下载的媒体");
          return;
        }
        const result = await downloadMediaFile(url, node.title || "media");
        if (result === "downloaded") showToast("已开始下载");
        else if (result === "shared") showToast("已打开系统分享，可保存到文件");
        else showToast("下载失败，请稍后重试");
      })();
    },
    onUngroup: () => ungroupSelection(),
    onToggleDialog: (node) => {
      updateSelectedIds(new Set([node.id]));
      setPanelFlash(true);
      window.setTimeout(() => setPanelFlash(false), 900);
      requestAnimationFrame(() => {
        detailEditorRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
    },
    onGenerateImage: (node) => {
      const text = (node.content || node.prompt).trim();
      if (!text) {
        showToast("文本节点还是空的，先写点内容再生成图片");
        return;
      }
      const gen = createGeneratorNode(node, text, `${node.title || "文本"} · 生成图`);
      if (!gen) return;
      void (async () => {
        await flushSave();
        markGenBusy(gen.id, true);
        markDirectGen(gen.id, true);
        try {
          const res = await api.generateImage({ projectId: gen.projectId, nodeId: gen.id });
          if (res.status === "done") showToast("生成完成");
          else if (res.status === "working") showToast("已开始后台生成，完成后结果会自动上板");
          else showToast(`生成失败：${res.error ?? "未知原因"}`);
        } catch {
          showToast("生成请求失败，请稍后重试");
        } finally {
          markGenBusy(gen.id, false);
          markDirectGen(gen.id, false);
          void refreshGraphFromServer();
        }
      })();
    },
    onDecreaseFont: (node) =>
      updateNode(node.id, {
        fontSize: Math.max(10, Math.round((node.fontSize ?? 12) - 2)),
      }),
    onIncreaseFont: (node) =>
      updateNode(node.id, {
        fontSize: Math.min(40, Math.round((node.fontSize ?? 12) + 2)),
      }),
    onUpload: (node) => {
      toolbarUploadTargetRef.current = node.id;
      if (toolbarUploadRef.current) {
        toolbarUploadRef.current.accept =
          node.type === "video" ? "video/*" : node.type === "audio" ? "audio/*" : "image/*";
        toolbarUploadRef.current.click();
      }
    },
    onCopyPrompt: (node) => {
      const prompt = (node.prompt || "").trim();
      if (!prompt) {
        showToast("这个节点没有提示词");
        return;
      }
      void (async () => {
        try {
          await navigator.clipboard.writeText(prompt);
          showToast("已复制提示词");
        } catch {
          const ta = document.createElement("textarea");
          ta.value = prompt;
          document.body.appendChild(ta);
          ta.select();
          try {
            document.execCommand("copy");
            showToast("已复制提示词");
          } catch {
            showToast("复制失败，请长按提示词手动复制");
          }
          ta.remove();
        }
      })();
    },
    onReversePrompt: (node) => {
      const tool = buildNode({
        type: "prompt-reverse",
        title: NODE_DEFAULTS["prompt-reverse"].title,
        x: node.x + node.width + 72,
        y: node.y,
        width: NODE_DEFAULTS["prompt-reverse"].w,
        height: NODE_DEFAULTS["prompt-reverse"].h,
        content: "",
        prompt: "",
        status: "idle",
        hidden: false,
        groupId: null,
        color: null,
      });
      if (!tool) return;
      const pid = projectIdRef.current;
      if (!pid) return;
      applyGraph(
        [...nodesRef.current, tool],
        [...edgesRef.current, { id: newId(), projectId: pid, fromNodeId: node.id, toNodeId: tool.id }],
      );
      updateSelectedIds(new Set([tool.id]));
      showToast("已创建逆推工具节点，正在运行");
      void (async () => {
        await flushSave();
        inFlightRunsRef.current.add(tool.id);
        beginRunFeedback(tool.id, "reverse:concise");
        markGenBusy(tool.id, true);
        try {
          const res = await api.runToolNode({
            projectId: pid,
            nodeId: tool.id,
            options: { reverseMode: "concise" },
          });
          let isWorking = false;
          if (res.status === "done") {
            showToast("逆推完成，文本节点已上板（在面板里可换其它逆推方式再跑）");
            settleRunFeedback(tool.id, "done");
            void queryClient.invalidateQueries({ queryKey: ["assets"] });
          } else if (res.status === "working") {
            isWorking = true;
            showToast("已提交后台逆推，完成后文本节点会自动上板");
          } else {
            showToast(`逆推失败：${res.error ?? "未知原因"}`);
            settleRunFeedback(tool.id, "failed");
          }
          if (!isWorking) inFlightRunsRef.current.delete(tool.id);
        } catch {
          showToast("逆推运行请求失败，请稍后重试");
          settleRunFeedback(tool.id, "failed");
          inFlightRunsRef.current.delete(tool.id);
        } finally {
          markGenBusy(tool.id, false);
          void refreshGraphFromServer();
        }
      })();
    },
    onToggleFreeResize: (node) => {
      updateNode(node.id, { freeResize: !node.freeResize });
      showToast(
        node.freeResize
          ? "已关闭自由尺寸：拖动缩放时保持比例"
          : "已开启自由尺寸：节点可非等比拉伸",
      );
    },
    onCrop: (node) => setEditorDialog({ kind: "crop", node }),
    onSplit: (node) => setEditorDialog({ kind: "split", node }),
    onUpscale: (node) => setEditorDialog({ kind: "upscale", node }),
    onSuperResolve: (node) => setEditorDialog({ kind: "super", node }),
    onAngle: (node) => setEditorDialog({ kind: "angle", node }),
    onViewImage: (node) => openNodePreview(node),
  };

  const handleToolbarUpload = useCallback(
    async (files: FileList | null) => {
      const targetId = toolbarUploadTargetRef.current;
      toolbarUploadTargetRef.current = null;
      const file = files?.[0];
      if (!targetId || !file) return;
      const node = nodesRef.current.find((n) => n.id === targetId);
      if (!node) return;
      if (!file.type.startsWith(`${node.type}/`)) {
        showToast(`请选择${NODE_TYPE_LABEL[node.type]}文件`);
        return;
      }
      markGenBusy(node.id, true);
      try {
        const { dataBase64, mimeType } = await fileToBase64(file);
        const res = await api.replaceNodeMedia({
          nodeId: node.id,
          fileName: file.name,
          mimeType,
          dataBase64,
        });
        const next = nodesRef.current.map((n) => (n.id === node.id ? { ...n, ...res.node } : n));
        nodesRef.current = next;
        setNodes(next);
        showToast(
          res.filePath
            ? `已替换「${node.title}」并落盘到项目目录`
            : `已替换「${node.title}」（落盘未成功，稍后会再试）`,
        );
        void queryClient.invalidateQueries({ queryKey: ["assets"] });
        void refreshGraphFromServer();
      } catch {
        showToast("替换失败，请稍后重试");
      } finally {
        markGenBusy(node.id, false);
      }
    },
    [markGenBusy, nodesRef, refreshGraphFromServer, setNodes, showToast, toolbarUploadTargetRef],
  );

  const handleCropConfirm = useCallback(
    (node: CanvasNode, rect: CropRect) =>
      runEditorOp(node, "裁剪", () => api.cropNodeImage({ nodeId: node.id, rect }), () => "裁剪完成，新节点已上板"),
    [runEditorOp],
  );

  const handleSplitConfirm = useCallback(
    (node: CanvasNode, params: SplitParams) =>
      runEditorOp(
        node,
        "切分",
        () => api.splitNodeImage({ nodeId: node.id, ...params }),
        (res) => `切分完成，${res.resultNodeIds.length} 个节点已排布在原图下方`,
      ),
    [runEditorOp],
  );

  const handleUpscaleConfirm = useCallback(
    (node: CanvasNode, params: UpscaleParams) =>
      runEditorOp(node, "放大", () => api.upscaleNodeImage({ nodeId: node.id, ...params }), () => "放大完成，新节点已上板"),
    [runEditorOp],
  );

  const handleAngleConfirm = useCallback(
    async (node: CanvasNode, params: AngleParams) => {
      setEditorDialog(null);
      const prompt = `换一个视角：方位角 ${params.horizontalAngle}°、俯仰角 ${params.pitchAngle}°、距离 ${params.cameraDistance}，保持主体与风格不变`;
      const gen = createGeneratorNode(node, prompt, `${node.title || "图片"} · 换角度`);
      if (!gen) return;
      await flushSave();
      markGenBusy(gen.id, true);
      try {
        const res = await api.generateImage({ projectId: gen.projectId, nodeId: gen.id });
        if (res.status === "working") showToast("换角度已开始后台生成，完成后结果会自动上板");
        else if (res.status === "done") showToast("生成完成，结果节点已上板");
        else showToast(`换角度失败：${res.error ?? "未知原因"}`);
      } catch {
        showToast("换角度请求失败，请稍后重试");
      } finally {
        markGenBusy(gen.id, false);
        void refreshGraphFromServer();
      }
    },
    [createGeneratorNode, flushSave, markGenBusy, refreshGraphFromServer, setEditorDialog, showToast],
  );

  const handleMaskConfirm = useCallback(
    async (maskNode: CanvasNode, payload: MaskSavePayload) => {
      setEditorDialog(null);
      const pid = projectIdRef.current;
      if (!pid) return;
      markGenBusy(maskNode.id, true);
      try {
        await flushSave();
        const maskBase64 = payload.maskDataUrl.replace(/^data:image\/png;base64,/, "");
        const strokesBase64 = payload.strokesDataUrl.replace(/^data:image\/png;base64,/, "");
        const replaced = await api.replaceNodeMedia({
          nodeId: maskNode.id,
          fileName: maskNode.title || "绘制蒙版.png",
          mimeType: "image/png",
          dataBase64: maskBase64,
          strokesBase64,
          maskStateJson: payload.maskStateJson,
        });
        const savedMask = replaced.node;
        const parsedSize = parseGenSize(savedMask.genSize);
        const fitted =
          !savedMask.freeResize && parsedSize
            ? maskCardSizeForAspect(parsedSize.w, parsedSize.h)
            : null;
        const resizedMask =
          fitted &&
          (Math.abs(fitted.width - savedMask.width) > 2 ||
            Math.abs(fitted.height - savedMask.height) > 2)
            ? { ...savedMask, ...fitted }
            : savedMask;
        nodesRef.current = nodesRef.current.map((n) =>
          n.id === resizedMask.id ? resizedMask : n,
        );
        setNodes(nodesRef.current);
        if (resizedMask !== savedMask && fitted) {
          updateNode(resizedMask.id, fitted);
        }
        showToast("蒙版已保存到节点，可向右拖线生成图片");
      } catch {
        showToast("保存蒙版失败，请稍后重试");
      } finally {
        markGenBusy(maskNode.id, false);
        void refreshGraphFromServer();
      }
    },
    [flushSave, markGenBusy, nodesRef, projectIdRef, refreshGraphFromServer, setEditorDialog, setNodes, showToast, updateNode],
  );

  return {
    toolbarHandlers,
    handleToolbarUpload,
    handleCropConfirm,
    handleSplitConfirm,
    handleUpscaleConfirm,
    handleAngleConfirm,
    handleMaskConfirm,
  };
}

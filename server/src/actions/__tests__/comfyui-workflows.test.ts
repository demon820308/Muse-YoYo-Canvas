import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getNodeGenEngine,
  getWorkflowsDirs,
  handleComfyUi,
  readComfyUiConfig,
  setNodeGenEngine,
  validateComfyBaseUrl,
  writeComfyUiConfig,
} from "../../../../local/comfyui";
import {
  analyzeWorkflow,
  compileUiToApi,
  isApiPrompt,
  isUiWorkflow,
} from "../comfyui-compiler";
import {
  extractHistoryOutputs,
  prepareWorkflowExecution,
  resolveBootWorkflowPrompt,
  resolveEnabledOutputIds,
} from "../comfyui-workflows";

describe("comfyui-compiler", () => {
  test("compiles UI workflow with Reroute and PrimitiveNode into API prompt", async () => {
    const uiWorkflow = {
      nodes: [
        {
          id: 1,
          type: "LoadImage",
          title: "首帧",
          mode: 0,
          inputs: [],
          outputs: [{ name: "IMAGE", type: "IMAGE", links: [10] }],
          widgets_values: ["sample.png", "image"],
        },
        {
          id: 2,
          type: "Reroute",
          mode: 0,
          inputs: [{ name: "", type: "*", link: 10 }],
          outputs: [{ name: "", type: "IMAGE", links: [11] }],
        },
        {
          id: 3,
          type: "CLIPTextEncode",
          title: "正向提示词",
          mode: 0,
          inputs: [],
          outputs: [{ name: "CONDITIONING", type: "CONDITIONING", links: [12] }],
          widgets_values: ["a cute cat"],
        },
        {
          id: 4,
          type: "PrimitiveNode",
          mode: 0,
          inputs: [],
          outputs: [{ name: "INT", type: "INT", links: [13] }],
          widgets_values: [42, "fixed"],
        },
        {
          id: 5,
          type: "KSampler",
          mode: 0,
          inputs: [
            { name: "positive", type: "CONDITIONING", link: 12 },
            { name: "seed", type: "INT", widget: { name: "seed" }, link: 13 },
          ],
          outputs: [{ name: "LATENT", type: "LATENT", links: [14] }],
          widgets_values: [1, "randomize", 20, 7.5],
        },
        {
          id: 6,
          type: "SaveImage",
          title: "保存结果",
          mode: 0,
          inputs: [{ name: "images", type: "IMAGE", link: 11 }],
          outputs: [],
          widgets_values: ["ComfyUI"],
        },
      ],
      links: [
        [10, 1, 0, 2, 0, "IMAGE"],
        [11, 2, 0, 6, 0, "IMAGE"],
        [12, 3, 0, 5, 0, "CONDITIONING"],
        [13, 4, 0, 5, 1, "INT"],
        [14, 5, 0, 6, 0, "LATENT"],
      ],
    };

    expect(isUiWorkflow(uiWorkflow)).toBe(true);
    expect(isApiPrompt(uiWorkflow)).toBe(false);

    const { apiPrompt } = compileUiToApi(uiWorkflow, {});
    expect(isApiPrompt(apiPrompt)).toBe(true);
    expect(apiPrompt["2"]).toBeUndefined(); // Reroute removed
    expect(apiPrompt["4"]).toBeUndefined(); // PrimitiveNode inlined
    expect(apiPrompt["5"].inputs.seed).toBe(42);
    expect(apiPrompt["6"].inputs.images).toEqual(["1", 0]);

    const analyzed = await analyzeWorkflow(uiWorkflow, {});
    expect(analyzed.outputs.length).toBe(1);
    expect(analyzed.outputs[0]?.classType).toBe("SaveImage");
    expect(analyzed.ports.some((p) => p.kind === "image")).toBe(true);
  });

  test("recognizes YoYoLite marker nodes in API prompt", async () => {
    const apiWf = {
      "1": {
        class_type: "YoYoLiteInputImage",
        inputs: { name: "参考图", image: "a.png" },
      },
      "2": {
        class_type: "YoYoLiteInputText",
        inputs: { name: "提示词", text: "hello" },
      },
      "3": {
        class_type: "YoYoLiteOutput",
        inputs: { name: "成片", images: ["1", 0] },
      },
    };
    const analyzed = await analyzeWorkflow(apiWf, {});
    expect(analyzed.hasMarkers).toBe(true);
    expect(analyzed.ports.map((p) => p.name)).toEqual(["参考图", "提示词"]);
    expect(analyzed.outputs.map((o) => o.name)).toEqual(["成片"]);
  });

  test("deduplicates duplicate YoYoLite markers and extracts yoyo output items without duplication", async () => {
    const dupWf = {
      "1": { class_type: "YoYoLiteInputText", inputs: { name: "提示词", text: "cat" } },
      "2": { class_type: "YoYoLiteInputText", inputs: { name: "提示词", text: "bad", role: "negative" } },
      "3": { class_type: "YoYoLiteOutput", inputs: { name: "输出" } },
      "4": { class_type: "YoYoLiteOutput", inputs: { name: "输出" } },
    };
    const analyzed = await analyzeWorkflow(dupWf, {});
    expect(analyzed.ports.map((p) => p.name)).toEqual(["提示词", "提示词 2"]);
    expect(analyzed.ports.map((p) => p.role)).toEqual(["prompt", "negative"]);
    expect(analyzed.ports[0]?.defaultValue).toBe("cat");
    expect(analyzed.outputs.map((o) => o.name)).toEqual(["输出", "输出 2"]);

    const items = extractHistoryOutputs(
      {
        "3": {
          yoyo: [
            { name: "输出", kind: "image", path: "K:/ComfyUi/output/yoyo_canvas_lite/a.png" },
            { name: "输出", kind: "text", text: "ok" },
          ],
          images: [{ filename: "a.png", subfolder: "yoyo_canvas_lite", type: "output" }],
          text: ["ok"],
        },
      },
      new Map(),
      null,
    );
    expect(items).toEqual([
      { kind: "image", name: "输出", filename: "a.png", subfolder: "yoyo_canvas_lite", type: "output" },
      { kind: "text", name: "输出", text: "ok" },
    ]);
  });
});

describe("comfyui-workflows execution helpers", () => {
  test("prepareWorkflowExecution injects values, randomizes seed, and prunes disabled outputs", async () => {
    const apiWf = {
      "1": {
        class_type: "CLIPTextEncode",
        inputs: { text: "old prompt" },
      },
      "2": {
        class_type: "KSampler",
        inputs: { positive: ["1", 0], seed: "randomize", steps: 20 },
      },
      "3": {
        class_type: "SaveImage",
        inputs: { images: ["2", 0] },
      },
      "4": {
        class_type: "PreviewImage",
        inputs: { images: ["2", 0] },
      },
    };
    const analyzed = await analyzeWorkflow(apiWf, {});
    const textPort = analyzed.ports.find((p) => p.kind === "text")!;
    const { apiGraph, effectivePrompt } = await prepareWorkflowExecution({
      workflow: {
        id: "wf-1",
        name: "test",
        source: "saved",
        ui: null,
        api: analyzed.api,
        ports: analyzed.ports,
        outputs: analyzed.outputs,
        warnings: [],
        hasMarkers: false,
        updatedAt: Date.now(),
      },
      bindings: {},
      values: { [textPort.key]: "new cyberpunk city" },
      upstreamById: new Map(),
      enabledOutputIds: new Set(["3"]),
    });

    expect(apiGraph["1"].inputs.text).toBe("new cyberpunk city");
    expect(typeof apiGraph["2"].inputs.seed).toBe("number");
    expect(apiGraph["3"]).toBeDefined();
    expect(apiGraph["4"]).toBeUndefined();
    expect(effectivePrompt).toBe("new cyberpunk city");
  });

  test("prepareWorkflowExecution randomizes numeric seed when left blank and respects explicit seed", async () => {
    const apiWf = {
      "63": {
        class_type: "RandomNoise",
        inputs: { noise_seed: 381219347687442 },
      },
      "3": {
        class_type: "SaveImage",
        inputs: { images: ["63", 0] },
      },
    };
    const analyzed = await analyzeWorkflow(apiWf, {});
    const seedPort = analyzed.ports.find((p) => p.role === "seed")!;
    expect(seedPort).toBeDefined();

    const wf = {
      id: "wf-seed",
      name: "seed-test",
      source: "saved" as const,
      ui: null,
      api: analyzed.api,
      ports: analyzed.ports,
      outputs: analyzed.outputs,
      warnings: [],
      hasMarkers: false,
      updatedAt: Date.now(),
    };

    const seen = new Set<number>();
    for (let i = 0; i < 5; i++) {
      const { apiGraph } = await prepareWorkflowExecution({
        workflow: wf,
        bindings: {},
        values: {},
        upstreamById: new Map(),
      });
      seen.add(apiGraph["63"].inputs.noise_seed);
    }
    expect(seen.size).toBeGreaterThan(1);

    const fixed = await prepareWorkflowExecution({
      workflow: wf,
      bindings: {},
      values: { [seedPort.key]: "42" },
      upstreamById: new Map(),
    });
    expect(fixed.apiGraph["63"].inputs.noise_seed).toBe(42);
  });

  test("extractHistoryOutputs extracts images, gifs/videos, audio, and text", () => {
    const items = extractHistoryOutputs(
      {
        "10": { images: [{ filename: "out.png", subfolder: "", type: "output" }] },
        "11": { gifs: [{ filename: "clip.mp4", subfolder: "vid", type: "output", format: "video/h264-mp4" }] },
        "12": { audio: [{ filename: "bgm.mp3", subfolder: "", type: "output" }] },
        "13": { text: ["reversed prompt"] },
      },
      new Map(),
    );
    expect(items.map((i) => i.kind)).toEqual(["image", "video", "audio", "text"]);
  });

  test("resolveEnabledOutputIds falls back to defaultEnabled when unset, preserves explicit arrays", () => {
    const outputs = [
      { nodeId: "68", name: "Save", classType: "SaveImage", kind: "image" as const, isSaveNode: true, defaultEnabled: true },
      { nodeId: "98", name: "Prompt", classType: "PreviewAny", kind: "text" as const, isSaveNode: false, defaultEnabled: false },
      { nodeId: "106", name: "Preview", classType: "PreviewImage", kind: "image" as const, isSaveNode: false, defaultEnabled: false },
    ];
    expect([...(resolveEnabledOutputIds(outputs, undefined) ?? [])]).toEqual(["68"]);
    expect([...(resolveEnabledOutputIds(outputs, ["68", "98"]) ?? [])]).toEqual(["68", "98"]);
    expect([...(resolveEnabledOutputIds(outputs, []) ?? [])]).toEqual([]);
    expect(resolveEnabledOutputIds([], undefined)).toBeNull();
  });

  test("resolveBootWorkflowPrompt resolves direct/default prompt text and never leaks workflow config JSON", async () => {
    const wf = {
      id: "wf-boot",
      name: "boot-test",
      source: "saved" as const,
      ui: null,
      api: {},
      ports: [
        {
          key: "6.prompt",
          name: "prompt",
          kind: "text" as const,
          role: "prompt",
          nodeId: "6",
          targets: [{ nodeId: "6", input: "text" }],
          defaultValue: "default prompt text",
        },
      ],
      outputs: [],
      warnings: [],
      hasMarkers: false,
      updatedAt: Date.now(),
    };
    const fakeDb = {} as any;
    expect(
      await resolveBootWorkflowPrompt(fakeDb, wf, { values: { "6.prompt": "actual shot prompt" } }),
    ).toBe("actual shot prompt");
    expect(await resolveBootWorkflowPrompt(fakeDb, wf, {})).toBe("default prompt text");
  });
});

describe("local comfyui config & node engine persistence", () => {
  test("reads, writes, and switches node engines under YOYO_LOCAL_ROOT", () => {
    const prevRoot = process.env.YOYO_LOCAL_ROOT;
    const tempDir = mkdtempSync(join(tmpdir(), "yoyo-comfy-cfg-"));
    process.env.YOYO_LOCAL_ROOT = tempDir;
    try {
      const cfg0 = readComfyUiConfig();
      expect(cfg0.enabled).toBe(true);
      expect(cfg0.baseUrl).toBe("http://127.0.0.1:8188");

      writeComfyUiConfig({ baseUrl: "http://127.0.0.1:8189/", defaultImageWorkflowId: "wf-img" });
      expect(readComfyUiConfig().baseUrl).toBe("http://127.0.0.1:8189");
      expect(readComfyUiConfig().defaultImageWorkflowId).toBe("wf-img");

      expect(getNodeGenEngine("node-a")).toBe("muse");
      setNodeGenEngine("node-a", "comfyui");
      expect(getNodeGenEngine("node-a")).toBe("comfyui");
      setNodeGenEngine("node-a", "muse");
      expect(getNodeGenEngine("node-a")).toBe("muse");

      writeComfyUiConfig({ baseUrl: "192.168.1.50:8188" });
      writeComfyUiConfig({ baseUrl: "http://192.168.1.51:8188/" });
      writeComfyUiConfig({ baseUrl: "http://192.168.1.50:8188" });
      expect(readComfyUiConfig().recentUrls).toEqual([
        "http://192.168.1.50:8188",
        "http://192.168.1.51:8188",
        "http://127.0.0.1:8189",
      ]);

      writeComfyUiConfig({
        workflowsDir: " C:\\wf1 \n\n\\\\192.168.1.50\\wf2 ; C:\\wf1 ",
      });
      expect(getWorkflowsDirs()).toEqual(["C:\\wf1", "\\\\192.168.1.50\\wf2"]);
    } finally {
      if (prevRoot === undefined) delete process.env.YOYO_LOCAL_ROOT;
      else process.env.YOYO_LOCAL_ROOT = prevRoot;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("validateComfyBaseUrl allows local/LAN addresses and rejects public ones", async () => {
    expect(validateComfyBaseUrl("192.168.1.50:8188")).toEqual({
      ok: true,
      url: "http://192.168.1.50:8188",
    });
    expect(validateComfyBaseUrl("http://10.0.0.8:8188/")).toEqual({
      ok: true,
      url: "http://10.0.0.8:8188",
    });
    expect(validateComfyBaseUrl("http://172.16.5.2:8188")).toEqual({
      ok: true,
      url: "http://172.16.5.2:8188",
    });
    expect(validateComfyBaseUrl("http://gpu-box.local:8188")).toEqual({
      ok: true,
      url: "http://gpu-box.local:8188",
    });
    expect(validateComfyBaseUrl("http://[::1]:8188").ok).toBe(true);
    expect(validateComfyBaseUrl("https://example.com:8188").ok).toBe(false);
    expect(validateComfyBaseUrl("http://8.8.8.8:8188").ok).toBe(false);
    expect(validateComfyBaseUrl("ftp://192.168.1.50:8188").ok).toBe(false);

    const badCfgRes = await handleComfyUi(
      new Request("http://127.0.0.1:3737/comfyui/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: "https://example.com:8188" }),
      }),
      new URL("http://127.0.0.1:3737/comfyui/config"),
    );
    expect(badCfgRes.status).toBe(400);

    const badTestRes = await handleComfyUi(
      new Request("http://127.0.0.1:3737/comfyui/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: "http://8.8.8.8:8188" }),
      }),
      new URL("http://127.0.0.1:3737/comfyui/test"),
    );
    expect(badTestRes.status).toBe(400);
  });
});

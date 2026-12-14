import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getActiveLocalEngine,
  handleTela,
  readTelaConfig,
  writeTelaConfig,
} from "../tela";
import { getNodeGenEngine } from "../comfyui";
import {
  buildTelaJobForm,
  telaFramesForDuration,
  telaSizeForRatio,
} from "../../server/src/actions/tela-jobs";

function withTempRoot(fn: () => void | Promise<void>) {
  return async () => {
    const prevRoot = process.env.YOYO_LOCAL_ROOT;
    const dir = mkdtempSync(join(tmpdir(), "yoyo-tela-test-"));
    process.env.YOYO_LOCAL_ROOT = dir;
    try {
      await fn();
    } finally {
      if (prevRoot === undefined) delete process.env.YOYO_LOCAL_ROOT;
      else process.env.YOYO_LOCAL_ROOT = prevRoot;
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe("tela-jobs helpers", () => {
  it("maps ratios to 32-aligned WxH sizes", () => {
    for (const r of ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9"]) {
      const s = telaSizeForRatio(r, false);
      const [w = 0, h = 0] = s.split("x").map(Number);
      expect(w).toBeGreaterThan(0);
      expect(h).toBeGreaterThan(0);
      expect(w % 32).toBe(0);
      expect(h % 32).toBe(0);
    }
    expect(telaSizeForRatio("16:9", false, 0.6)).toBe("1024x576");
  });

  it("maps video duration to 17k+5 frame counts", () => {
    for (const sec of [3, 5, 8, 10]) {
      const f = telaFramesForDuration(sec);
      expect((f - 5) % 17).toBe(0);
      expect(f).toBeGreaterThanOrEqual(22);
    }
  });

  it("strips leftover storyboard shots and stale refs for t2v templates", () => {
    const form = buildTelaJobForm({
      template: {
        id: "tpl_t2v",
        name: "t2v",
        scenario: "t2v",
        snapshot: {
          scenario: "t2v",
          shots: [{ prompt: "", seconds: "3" }],
          refs: [{ kind: "image", path: "stale.png" }],
          loras: [{ file: "pika.safetensors", strength: 1, mode: "none" }],
          form: {
            checkpoint: "ckpt.safetensors",
            loras: [{ file: "stale_turbo.safetensors", strength: 1, mode: "fold" }],
          },
        },
      },
      prompt: "a cat walking",
      uploadedRefs: [],
    });
    expect(form.shots).toBeUndefined();
    expect(form.shotsPath).toBeUndefined();
    expect(form.refs).toBeUndefined();
    expect(form.loras).toEqual([{ file: "pika.safetensors", strength: 1, mode: "none" }]);
    expect(form.prompt).toBe("a cat walking");
  });
});

describe("local tela config & routes", () => {
  it(
    "defaults to comfyui and persists activeLocalEngine + baseUrl",
    withTempRoot(() => {
      expect(getActiveLocalEngine()).toBe("comfyui");
      const updated = writeTelaConfig({
        activeLocalEngine: "tela",
        baseUrl: "127.0.0.1:3005/",
        defaultImageTemplateId: "tpl_img",
      });
      expect(updated.activeLocalEngine).toBe("tela");
      expect(updated.baseUrl).toBe("http://127.0.0.1:3005");
      expect(readTelaConfig().defaultImageTemplateId).toBe("tpl_img");
      expect(getActiveLocalEngine()).toBe("tela");
    }),
  );

  it(
    "handles /tela/node-engine and rejects invalid engine",
    withTempRoot(async () => {
      const bad = await handleTela(
        new Request("http://127.0.0.1:3737/tela/node-engine", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ nodeId: "n1", engine: "invalid" }),
        }),
        new URL("http://127.0.0.1:3737/tela/node-engine"),
      );
      expect(bad.status).toBe(400);

      const ok = await handleTela(
        new Request("http://127.0.0.1:3737/tela/node-engine", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ nodeId: "n1", engine: "tela" }),
        }),
        new URL("http://127.0.0.1:3737/tela/node-engine"),
      );
      expect(ok.status).toBe(200);
      expect(getNodeGenEngine("n1")).toBe("tela");
    }),
  );
});

// YoYo画布 · 本地版 单功能逐项自动演示录屏脚本（基于 vercel-labs/agent-desktop + ffmpeg）
// 每个功能独立录制成一个 MP4 素材，并模拟真人鼠标曲线移动、停顿与点击关闭弹窗。
// 用法（在 Windows 交互式终端运行，先在 Chrome/Edge 打开 http://127.0.0.1:3737）：
//   bun ./scripts/record-demo.ts --app chrome
//   bun ./scripts/record-demo.ts --app chrome --scenes 4,7,9

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";

// Win32 光标平滑移动（60fps 贝塞尔曲线），配合 ffmpeg -draw_mouse 1 录下真实鼠标轨迹与悬停高亮
const user32 = dlopen("user32.dll", {
  GetCursorPos: { args: [FFIType.ptr], returns: FFIType.bool },
  SetCursorPos: { args: [FFIType.i32, FFIType.i32], returns: FFIType.bool },
});

function getCursorPos(): { x: number; y: number } {
  const buf = new Int32Array(2);
  if (user32.symbols.GetCursorPos(ptr(buf))) {
    return { x: buf[0] ?? 960, y: buf[1] ?? 540 };
  }
  return { x: 960, y: 540 };
}

async function moveCursorHuman(tx: number, ty: number): Promise<void> {
  const start = getCursorPos();
  const dx = tx - start.x;
  const dy = ty - start.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 4) {
    user32.symbols.SetCursorPos(Math.round(tx), Math.round(ty));
    return;
  }
  const durationMs = Math.min(820, Math.max(360, Math.round(dist * 0.72)));
  const steps = Math.max(22, Math.round(durationMs / 16));
  // 垂直于连线方向的轻微弧度，模拟真人手腕自然曲线
  const nx = -dy / dist;
  const ny = dx / dist;
  const bend = Math.min(95, dist * 0.14) * (dx >= 0 ? 1 : -1);
  const cx1 = start.x + dx * 0.33 + nx * bend;
  const cy1 = start.y + dy * 0.33 + ny * bend;
  const cx2 = start.x + dx * 0.68 + nx * bend * 0.55;
  const cy2 = start.y + dy * 0.68 + ny * bend * 0.55;

  for (let i = 1; i <= steps; i++) {
    const raw = i / steps;
    const t = raw < 0.5 ? 2 * raw * raw : 1 - Math.pow(-2 * raw + 2, 2) / 2;
    const u = 1 - t;
    const x =
      u * u * u * start.x +
      3 * u * u * t * cx1 +
      3 * u * t * t * cx2 +
      t * t * t * tx;
    const y =
      u * u * u * start.y +
      3 * u * u * t * cy1 +
      3 * u * t * t * cy2 +
      t * t * t * ty;
    user32.symbols.SetCursorPos(Math.round(x), Math.round(y));
    await sleep(Math.round(durationMs / steps));
  }
  user32.symbols.SetCursorPos(Math.round(tx), Math.round(ty));
}

type Envelope<T = unknown> = {
  ok: boolean;
  data?: T;
  error?: { code?: string; message?: string };
};

type WindowInfo = { id: string; title?: string; app?: string };
type Bounds = { x: number; y: number; width: number; height: number };
type TreeNode = {
  ref_id?: string;
  name?: string;
  role?: string;
  bounds?: Bounds;
  children?: TreeNode[];
};

function collectNodes(node: TreeNode | undefined, out: TreeNode[] = []): TreeNode[] {
  if (!node) return out;
  out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectNodes(child, out);
  }
  return out;
}

function findWebRoot(node: TreeNode | undefined): TreeNode | undefined {
  if (!node) return undefined;
  const r = (node.role ?? "").toLowerCase();
  if ((r === "document" || r === "webarea") && /yoyo|画布/i.test(node.name ?? "")) {
    return node;
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const hit = findWebRoot(child);
      if (hit) return hit;
    }
  }
  return undefined;
}

function findAnyWebRoot(node: TreeNode | undefined): TreeNode | undefined {
  if (!node) return undefined;
  const r = (node.role ?? "").toLowerCase();
  if (r === "document" || r === "webarea") return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const hit = findAnyWebRoot(child);
      if (hit) return hit;
    }
  }
  return undefined;
}

const argv = process.argv.slice(2);
function readArg(flag: string, fallback = ""): string {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
}

const requestedApp = readArg("--app", "");
const outDir = resolve(readArg("--out", "./recordings"));
const fps = Number(readArg("--fps", "30")) || 30;
const scenes = new Set(
  readArg("--scenes", "1,2,3,4,5,6,7,8,9,10")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n)),
);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const AGENT_BIN = Bun.which("agent-desktop");
const FFMPEG_BIN = Bun.which("ffmpeg");
if (!AGENT_BIN) throw new Error("未找到 agent-desktop，请先运行 npm install -g agent-desktop");
if (!FFMPEG_BIN) throw new Error("未找到 ffmpeg，请先安装并加入 PATH");

async function runAgent<T = unknown>(args: string[]): Promise<Envelope<T>> {
  const proc = Bun.spawn([AGENT_BIN!, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  const trimmed = out.trim();
  try {
    return JSON.parse(trimmed) as Envelope<T>;
  } catch {
    return {
      ok: false,
      error: { message: (err || trimmed || "invalid json").slice(0, 300) },
    };
  }
}

// 1. 锁定标题含 YoYo 的浏览器窗口
const winArgs = requestedApp ? ["list-windows", "--app", requestedApp] : ["list-windows"];
const winRes = await runAgent<WindowInfo[]>(winArgs);
if (!winRes.ok || !Array.isArray(winRes.data)) {
  throw new Error(
    `agent-desktop list-windows 失败：${winRes.error?.message ?? "unknown"}。请确认在 Windows 交互式终端中运行。`,
  );
}

const browserWindows = winRes.data.filter((w) =>
  requestedApp ? true : /chrome|edge|msedge/i.test(`${w.app ?? ""} ${w.title ?? ""}`),
);
const targetWin =
  browserWindows.find((w) => /yoyo|127\.0\.0\.1:3737|画布/i.test(w.title ?? "")) ??
  browserWindows[0];

if (!targetWin) {
  console.error("当前可见窗口：", winRes.data.map((w) => `[${w.app}] ${w.title}`).join(" | "));
  throw new Error("未找到运行中的 Chrome/Edge 窗口，请先打开 http://127.0.0.1:3737");
}

console.log(`目标窗口：[${targetWin.app ?? requestedApp}] ${targetWin.title} (${targetWin.id})`);
mkdirSync(outDir, { recursive: true });

// 2. 启动带拟真鼠标轨迹的 agent-desktop 会话
const sessRes = await runAgent<{ session_id: string }>([
  "session",
  "start",
  "--name",
  "yoyo-demo-human",
  "--cursor",
]);
if (!sessRes.ok || !sessRes.data?.session_id) {
  throw new Error(`启动 session 失败：${sessRes.error?.message}`);
}
const sessionId = sessRes.data.session_id;
const s = (args: string[]) => runAgent(["--session", sessionId, ...args]);

// 拟真鼠标参数：自然弧线、轻微过冲与微颤、点击前短暂停顿
await s([
  "cursor-overlay",
  "enable",
  "--accent",
  "#F59E0B",
  "--size",
  "1.2",
  "--travel-ms",
  "420,780",
  "--bow",
  "1.4",
  "--overshoot",
  "0.04",
  "--tremor",
  "1.2",
  "--dwell-ms",
  "220",
]);

async function snapshotWebNodes(): Promise<TreeNode[]> {
  const res = await s([
    "snapshot",
    "--window-id",
    targetWin!.id,
    "--max-depth",
    "35",
    "--timeout-ms",
    "15000",
    "-i",
    "--compact",
    "--include-bounds",
  ]);
  const tree = (res.data as { tree?: TreeNode } | undefined)?.tree;
  const webRoot = findWebRoot(tree) ?? findAnyWebRoot(tree) ?? tree;
  return collectNodes(webRoot);
}

async function clickWeb(
  name: string,
  opts?: { roles?: string[]; exact?: boolean; waitAfterMs?: number },
): Promise<boolean> {
  const nodes = await snapshotWebNodes();
  const targetLower = name.toLowerCase();
  const roleSet = new Set((opts?.roles ?? []).map((r) => r.toLowerCase()));
  const roleOk = (n: TreeNode) =>
    roleSet.size === 0 || roleSet.has((n.role ?? "").toLowerCase());

  const match =
    nodes.find(
      (n) => n.ref_id && roleOk(n) && (n.name ?? "").toLowerCase() === targetLower,
    ) ??
    (opts?.exact
      ? undefined
      : nodes.find(
          (n) =>
            n.ref_id && roleOk(n) && (n.name ?? "").toLowerCase().includes(targetLower),
        ));

  if (!match?.ref_id) {
    console.warn(`  [跳过] 未找到 [${name}]（网页子树共 ${nodes.length} 个交互节点）`);
    return false;
  }

  let bounds = match.bounds;
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    const bRes = await s(["get", match.ref_id, "--property", "bounds"]);
    const bData = bRes.data as { bounds?: Bounds; value?: Bounds } | undefined;
    bounds = bData?.bounds ?? bData?.value;
  }

  if (bounds && bounds.width > 0 && bounds.height > 0) {
    const cx = Math.round(bounds.x + bounds.width / 2);
    const cy = Math.round(bounds.y + bounds.height / 2);
    console.log(`  -> 移动并点击 [${match.name}] (${cx}, ${cy})`);
    await moveCursorHuman(cx, cy);
    // 悬停短暂停顿，让按钮 hover 态清晰呈现
    await sleep(220);
    const clickRes = await s(["--headed", "mouse-click", "--xy", `${cx},${cy}`]);
    if (!clickRes.ok) {
      console.warn(`  [回退] 物理点击失败，改用语义点击：${clickRes.error?.message}`);
      await s(["click", match.ref_id]);
    }
  } else {
    console.log(`  -> 点击 [${match.name}] (${match.role}, ${match.ref_id})`);
    const clickRes = await s(["click", match.ref_id]);
    if (!clickRes.ok) {
      console.warn(`  [失败] 点击 [${match.name}]：${clickRes.error?.message}`);
      return false;
    }
  }
  await sleep(opts?.waitAfterMs ?? 1500);
  return true;
}

async function closeByClickOrEsc(
  label: string,
  opts?: { roles?: string[]; exact?: boolean },
): Promise<void> {
  const closed = await clickWeb(label, {
    roles: opts?.roles,
    exact: opts?.exact,
    waitAfterMs: 900,
  });
  if (!closed) {
    await s(["--headed", "press", "escape"]);
    await sleep(700);
  }
}

async function recordClip(num: number, slug: string, fn: () => Promise<void>): Promise<void> {
  const file = resolve(outDir, `${String(num).padStart(2, "0")}-${slug}.mp4`);
  console.log(`\n>>> 开始录制 [${String(num).padStart(2, "0")}] ${slug} → ${file}`);
  const rec = Bun.spawn(
    [
      FFMPEG_BIN!,
      "-y",
      "-loglevel",
      "error",
      "-f",
      "gdigrab",
      "-draw_mouse",
      "1",
      "-framerate",
      String(fps),
      "-i",
      "desktop",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "20",
      "-pix_fmt",
      "yuv420p",
      file,
    ],
    { stdin: "pipe", stdout: "ignore", stderr: "inherit" },
  );
  // 给每段留足片头呼吸感
  await sleep(900);
  try {
    await fn();
  } finally {
    // 给每段留足片尾缓冲，方便剪辑转场
    await sleep(800);
    try {
      rec.stdin.write("q\n");
      rec.stdin.flush();
      rec.stdin.end();
    } catch {
      rec.kill();
    }
    await rec.exited;
  }
  console.log(`<<< 完成：${file}`);
}

try {
  await s(["--headed", "focus-window", "--window-id", targetWin.id]);
  await sleep(800);
  console.log("正在预热 Chrome 无障碍树...");
  const warmNodes = await snapshotWebNodes();
  console.log(`预热完成：网页子树共 ${warmNodes.length} 个交互节点`);

  // 01｜画布外观（主题/背景）
  if (scenes.has(1)) {
    await recordClip(1, "appearance", async () => {
      if (await clickWeb("画布外观", { exact: true, waitAfterMs: 2400 })) {
        await closeByClickOrEsc("画布外观", { exact: true });
      }
    });
  }

  // 02｜项目菜单（新建/导入/更改目录/导出 .yoyo-canvas.zip）
  if (scenes.has(2)) {
    await recordClip(2, "project-menu", async () => {
      if (await clickWeb("项目菜单", { exact: true, waitAfterMs: 2600 })) {
        await closeByClickOrEsc("项目菜单", { exact: true });
      }
    });
  }

  // 03｜项目切换下拉列表
  if (scenes.has(3)) {
    await recordClip(3, "project-switch", async () => {
      if (await clickWeb("切换项目", { exact: true, waitAfterMs: 2200 })) {
        await closeByClickOrEsc("切换项目", { exact: true });
      }
    });
  }

  // 04｜AGY 本地引擎弹窗
  if (scenes.has(4)) {
    await recordClip(4, "engine-agy", async () => {
      if (await clickWeb("AGY", { roles: ["button"], waitAfterMs: 3000 })) {
        await closeByClickOrEsc("关闭AGY 本地引擎与 Nano Banana", { roles: ["button"] });
      }
    });
  }

  // 05｜Gemini 网页版生图弹窗
  if (scenes.has(5)) {
    await recordClip(5, "engine-gemini-web", async () => {
      if (await clickWeb("Gemini 网页", { roles: ["button"], waitAfterMs: 3000 })) {
        await closeByClickOrEsc("关闭Gemini 网页版生图（Pro 会员直连）", { roles: ["button"] });
      }
    });
  }

  // 06｜YoYo桥设置弹窗
  if (scenes.has(6)) {
    await recordClip(6, "engine-bridge", async () => {
      if (await clickWeb("YoYo桥", { roles: ["button"], waitAfterMs: 3000 })) {
        await closeByClickOrEsc("关闭YoYo桥配置与诊断", { roles: ["button"] });
      }
    });
  }

  // 07｜新建图片节点（完整展示 3.5 秒呼吸高亮后点击撤销）
  if (scenes.has(7)) {
    await recordClip(7, "add-image-node", async () => {
      if (await clickWeb("图片", { roles: ["button"], exact: true, waitAfterMs: 4200 })) {
        await clickWeb("撤销", { roles: ["button"], exact: true, waitAfterMs: 1000 });
      }
    });
  }

  // 08｜扩展工具节点菜单（抽帧/接力/提音频/配乐/逆推/蒙版/便签）
  if (scenes.has(8)) {
    await recordClip(8, "extension-nodes", async () => {
      if (await clickWeb("扩展节点", { exact: true, waitAfterMs: 2800 })) {
        await closeByClickOrEsc("扩展节点", { exact: true });
      }
    });
  }

  // 09｜画布 AI Agent 抽屉
  if (scenes.has(9)) {
    await recordClip(9, "agent-drawer", async () => {
      if (await clickWeb("打开画布 Agent", { roles: ["button"], exact: true, waitAfterMs: 2800 })) {
        await closeByClickOrEsc("关闭 Agent 面板", { roles: ["button"], exact: true });
      }
    });
  }

  // 10｜Agent Skills 面板
  if (scenes.has(10)) {
    await recordClip(10, "agent-skills", async () => {
      if (await clickWeb("打开画布 Agent", { roles: ["button"], exact: true, waitAfterMs: 1500 })) {
        await clickWeb("Skills", { waitAfterMs: 3000 });
        await clickWeb("返回对话", { waitAfterMs: 700 });
        await closeByClickOrEsc("关闭 Agent 面板", { roles: ["button"], exact: true });
      }
    });
  }

  console.log(`\n全部选定单功能素材录制完成，输出目录：${outDir}`);
} finally {
  await s(["cursor-overlay", "disable"]).catch(() => {});
  await runAgent(["session", "end", sessionId]).catch(() => {});
}

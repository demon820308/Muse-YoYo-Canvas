// [yoyo-local] 本地后端 HTTP 服务（Bun.serve，端口 3737）：
//   POST /actions     画布动作分发：{ action, args } → 动作返回值；
//                     请求/响应过动作自带 zod schema，与云端口径一致
//   GET  /blobs/*     本地 blob 字节（ctx.blobs.getUrl 的落地）
//   *    /bridge/*    本地桥端点（local/bridge.ts，令牌鉴权）
//   GET  /bridge-admin 桥账号管理页（local/bridge-admin.ts，多账号切换）
//   GET  /*           前端静态文件（client/dist，SPA 回退 index.html）
// 本模块只由 local/server.ts 在注入环境变量后动态导入。

import { existsSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import type { ActionDefinition, Ctx } from "@hatch/space-sdk";
import { Actions } from "../server/src/actions";
import { ensureBridgeJobsTable } from "../server/src/actions/bridge-jobs";
import { recoverComfyWorkflowsOnBoot } from "../server/src/actions/comfyui-workflows";
import { recoverTelaJobsOnBoot } from "../server/src/actions/tela-jobs";
import type { Db } from "../server/src/actions/contracts";
import { resolveBlobForHttp } from "./blobs";
import { handleAgent } from "./agent";
import { handleBridge } from "./bridge";
import { handleBridgeAdmin } from "./bridge-admin";
import { handleComfyUi } from "./comfyui";
import { handleTela } from "./tela";
import { CLIENT_DIST, HOST, PORT } from "./config";
import { createCtx } from "./ctx";
import { openDb } from "./db";
import {
  isAllowedLocalWrite,
  safeDecodeURIComponent,
  serveFileWithRange,
} from "./http-guard";
import { tunnelWizard } from "./tunnel";

const { db } = openDb();
await ensureBridgeJobsTable(db as unknown as Db);
const ctx: Ctx = createCtx(db);
void recoverComfyWorkflowsOnBoot(ctx, db as unknown as Db).catch((err) => {
  console.warn("[comfyui] 启动恢复任务失败：", err);
});
void recoverTelaJobsOnBoot(ctx, db as unknown as Db).catch((err) => {
  console.warn("[tela] 启动恢复任务失败：", err);
});

const actionByName = Actions as unknown as Record<
  string,
  ActionDefinition | undefined
>;

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function errorMessage(err: unknown, action?: string): string {
  if (err && typeof err === "object" && "issues" in err) {
    const issues = (err as { issues: { message: string; path: PropertyKey[] }[] }).issues;
    const first = issues[0];
    if (first) {
      const at = first.path.length ? `（${first.path.join(".")}）` : "";
      return `参数不合要求${at}：${first.message}`;
    }
  }
  const raw = err instanceof Error ? err.message : String(err);
  if (/^(ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EBUSY|SQLITE_)\b/.test(raw)) {
    return action ? `操作「${action}」读写本地文件或数据库失败，请查看服务端日志` : "本地读写失败，请查看服务端日志";
  }
  return raw;
}

async function handleAction(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as
    | { action?: string; args?: unknown }
    | null;
  if (!body?.action) {
    return Response.json({ error: "请求缺少 action" }, { status: 400 });
  }
  const def = actionByName[body.action];
  if (!def) {
    return Response.json({ error: `未知动作：${body.action}` }, { status: 404 });
  }
  try {
    const args = def.request.parse(body.args ?? {});
    const result = await def.handler(ctx, args as never);
    return Response.json(def.response.parse(result));
  } catch (err) {
    const isValidation =
      err && typeof err === "object" && "issues" in err;
    console.error(`[actions] ${body.action} 失败：`, err);
    return Response.json(
      { error: errorMessage(err, body.action) },
      { status: isValidation ? 400 : 500 },
    );
  }
}

function serveStatic(pathname: string): Response {
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const full = resolve(CLIENT_DIST, rel);
  const relToDist = relative(CLIENT_DIST, full);
  if (relToDist.startsWith("..") || isAbsolute(relToDist)) {
    return new Response("forbidden", { status: 403 });
  }
  const target = existsSync(full) && statSync(full).isFile()
    ? full
    : resolve(CLIENT_DIST, "index.html");
  if (!existsSync(target)) {
    return new Response(
      "前端尚未构建：先运行 bun run build:client（或用 bun run local:dev 启动）",
      { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  }
  return new Response(Bun.file(target), {
    headers: {
      "content-type":
        STATIC_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream",
      "cache-control": target.endsWith("index.html") ? "no-cache" : "public, max-age=3600",
    },
  });
}

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  maxRequestBodySize: 512 * 1024 * 1024,
  // 避免 Bun 默认 10s 空闲回收 Keep-Alive 连接，与 cloudflared/云端复用连接撞车引发 ECONNRESET
  idleTimeout: 255,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") {
      return Response.json({ ok: true, app: "yoyo-local" });
    }
    if (url.pathname.startsWith("/bridge/")) {
      return handleBridge(req, url, { db, ctx });
    }
    if (
      req.method !== "GET" &&
      req.method !== "HEAD" &&
      req.method !== "OPTIONS" &&
      !isAllowedLocalWrite(req, url, HOST)
    ) {
      return Response.json(
        { error: "forbidden_cross_origin" },
        { status: 403 },
      );
    }
    if (url.pathname.startsWith("/agent/")) {
      return handleAgent(req, url, { db: db as unknown as Db });
    }
    if (url.pathname.startsWith("/comfyui/")) {
      return handleComfyUi(req, url);
    }
    if (url.pathname.startsWith("/tela/")) {
      return handleTela(req, url);
    }
    if (
      url.pathname === "/bridge-admin" ||
      url.pathname.startsWith("/bridge-admin/")
    ) {
      return handleBridgeAdmin(req, url, { db });
    }
    if (url.pathname === "/actions" && req.method === "POST") {
      return handleAction(req);
    }
    if (url.pathname.startsWith("/blobs/") && req.method === "GET") {
      const segments = url.pathname
        .slice("/blobs/".length)
        .split("/")
        .map(safeDecodeURIComponent);
      if (segments.some((s) => s === null)) {
        return new Response("invalid blob key encoding", { status: 400 });
      }
      const key = (segments as string[]).join("/");
      const found = resolveBlobForHttp(key);
      if (!found) return new Response("blob not found", { status: 404 });
      return serveFileWithRange(req, found.path, found.contentType, {
        "cache-control": "public, max-age=31536000, immutable",
      });
    }
    if (req.method === "GET") return serveStatic(url.pathname);
    return new Response("not found", { status: 404 });
  },
});

console.log(`YoYo画布本地版已启动：http://${HOST}:${server.port}`);
console.log(`数据目录：${process.env.YOYO_LOCAL_ROOT}`);

process.on("exit", () => tunnelWizard.stopRun());
void tunnelWizard
  .ensureRunning()
  .then((msg) => {
    if (msg) console.log(`[tunnel] ${msg}`);
  })
  .catch((err) => {
    console.warn("[tunnel] 自动拉起隧道失败：", err);
  });

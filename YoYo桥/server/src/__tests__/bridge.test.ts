// 特征测试：YoYo桥的存储层 / 出站层 / 执行器 / 同步空转。
// 存储层用真内存 SQLite（按序应用 drizzle 迁移）验证行为，不用
// 手写假 DB；transport 用 fake fetch；执行器用 fake ctx 记录调用。
// 口径纪律：桥是纯执行器——这里只断言「原样透传」（targetSize、
// durationSeconds、prompt），不断言任何桥侧推导的像素/归一结果。

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { eq } from "drizzle-orm";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "@hatch/space-sdk";
import { Contracts } from "@space/privileged";
import * as schema from "../schema";
import {
AUTH_FAILURE_LIMIT,
AUTH_PAUSE_MS,
CONNECTION_ONLINE_WINDOW_MS,
acquireSyncLease,
authPaused,
clearAuthBackoff,
clearSlotError,
configIdForSlot,
countBridgeJobsByStatus,
effectivePairingId,
getBridgeConfig,
getBridgeJob,
getPairingHealth,
insertBridgeJob,
maskBridgeToken,
pairingConnection,
pairingIdForSlot,
parseRecentErrors,
recordAuthFailure,
recordSlotError,
recordSlotOnline,
releaseSyncLease,
slotOfPairingId,
transitionBridgeJob,
updateBridgeConfig,
type Db,
type PairingSlot,
} from "../bridge-store";
import {
BridgeAuthError,
BridgeUnreachableError,
bridgeErrorKind,
createBridgeTransport,
normalizeBridgeBaseUrl,
type BridgeTransport,
} from "../bridge-transport";
import {
PermanentJobError,
buildTaskMessage,
executeSyncJob,
extractReverseRelPath,
extractTargetSize,
mechanicalOrientation,
parseTaskPayload,
prepareTaskJob,
spawnPreparedTask,
validateSyncPayload,
type ParsedTaskPayload,
} from "../bridge-executor";
import {
ORPHANED_QUEUED_ERROR,
STALE_WORKING_ERROR,
STALE_WORKING_MS,
reconcileOrphanedQueued,
settleStaleWorking,
zeroCounts,
} from "../bridge-deliver";
import { Actions } from "../actions";

const MIGRATIONS_DIR = join(import.meta.dir, "../../../drizzle");

function makeDb(): { db: Db; sqlite: Database } {
  const sqlite = new Database(":memory:");
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sqlText = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    for (const stmt of sqlText.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed) sqlite.exec(trimmed);
    }
  }
  const db = drizzle(sqlite, { schema }) as unknown as Db;
  return { db, sqlite };
}

async function insertJob(
  db: Db,
  jobId: string,
  kind: string,
  payload: unknown,
  slot: PairingSlot = 1,
): Promise<void> {
  await insertBridgeJob(db, {
    jobId,
    kind,
    localProjectId: "lp",
    localNodeId: "ln",
    pairingId: pairingIdForSlot(slot),
    payload: JSON.stringify(payload),
  });
}

// ---------------------------------------------------------------------------
// 迁移与存储层
// ---------------------------------------------------------------------------

describe("迁移建表", () => {
  test("bridge_config / bridge_jobs 存在且列齐全，entries 已删除", () => {
    const { sqlite } = makeDb();
    const tables = sqlite
      .query("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toContain("bridge_config");
    expect(names).toContain("bridge_jobs");
    expect(names).toContain("bridge_backups");
    expect(names).not.toContain("entries");
    const jobCols = (
      sqlite.query("PRAGMA table_info(bridge_jobs)").all() as { name: string }[]
    ).map((c) => c.name);
    for (const col of [
      "job_id", "kind", "status", "local_project_id", "local_node_id",
      "pairing_id",
      "payload", "job_dir", "result_type", "result_text",
      "result_file_path", "result_file_name", "result_content_type",
      "result_title", "gen_size", "error", "created_at", "updated_at",
    ]) {
      expect(jobCols).toContain(col);
    }
    const configCols = (
      sqlite.query("PRAGMA table_info(bridge_config)").all() as { name: string }[]
    ).map((c) => c.name);
    const backupCols = (
      sqlite.query("PRAGMA table_info(bridge_backups)").all() as { name: string }[]
    ).map((c) => c.name);
    expect(backupCols).toEqual(["id", "created_at", "payload"]);
    for (const col of [
      "id", "label", "base_url", "token", "last_online_at", "last_error",
      "last_error_at", "sync_lease_until", "sync_lease_owner", "updated_at",
    ]) {
      expect(configCols).toContain(col);
    }
    // 0005 加、0007 删、0008 重新加回的三列（401 退避 + 错误历史）
    for (const col of [
      "consecutive_auth_failures", "auth_paused_until", "recent_errors",
    ]) {
      expect(configCols).toContain(col);
    }
  });
});

describe("迁移 0003：单配对改双槽位", () => {
  test("旧 id='bridge' 行改名为 'bridge-1' 且数据原样保留；bridge_jobs 新增 pairing_id", () => {
    // 只应用 0001+0002，手工造一行旧配对，再应用 0003。
    const sqlite = new Database(":memory:");
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const apply = (file: string) => {
      const sqlText = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      for (const stmt of sqlText.split("--> statement-breakpoint")) {
        const trimmed = stmt.trim();
        if (trimmed) sqlite.exec(trimmed);
      }
    };
    for (const file of files.filter((f) => !f.startsWith("0003"))) apply(file);
    sqlite.exec(
      `INSERT INTO bridge_config (id, base_url, token, last_online_at, updated_at)
       VALUES ('bridge', 'https://yoyo-bridge.ck971.cc.cd', 'tok-keep-me', 123456789, 42)`,
    );
    sqlite.exec(
      `INSERT INTO bridge_jobs (job_id, kind, status, payload, created_at, updated_at)
       VALUES ('legacy-job', 'text', 'cleaned', '{}', 1, 2)`,
    );
    for (const file of files.filter((f) => f.startsWith("0003"))) apply(file);
    const rows = sqlite
      .query("SELECT id, base_url, token, last_online_at FROM bridge_config")
      .all() as { id: string; base_url: string; token: string; last_online_at: number }[];
    expect(rows).toEqual([
      {
        id: "bridge-1",
        base_url: "https://yoyo-bridge.ck971.cc.cd",
        token: "tok-keep-me",
        last_online_at: 123456789,
      },
    ]);
    const job = sqlite
      .query("SELECT pairing_id FROM bridge_jobs WHERE job_id = 'legacy-job'")
      .get() as { pairing_id: string | null };
    expect(job.pairing_id).toBeNull();
    sqlite.close();
  });
});

describe("bridge-store", () => {
  test("配置行 get-or-create：首次建行带默认值，再读同一行", async () => {
    const { db } = makeDb();
    const first = await getBridgeConfig(db, 1);
    expect(first.id).toBe("bridge-1");
    expect(first.baseUrl).toBe("");
    expect(first.token).toBe("");
    expect(first.lastOnlineAt).toBeNull();
    const second = await getBridgeConfig(db, 1);
    expect(second.id).toBe("bridge-1");
    await updateBridgeConfig(db, 1, { baseUrl: "https://t.example.com" });
    const third = await getBridgeConfig(db, 1);
    expect(third.baseUrl).toBe("https://t.example.com");
  });

  test("两槽位配置互不影响：写一槽位不碰另一槽位，租约各自独立", async () => {
    const { db } = makeDb();
    expect(configIdForSlot(1)).toBe("bridge-1");
    expect(configIdForSlot(2)).toBe("bridge-2");
    await updateBridgeConfig(db, 1, {
      baseUrl: "https://one.example",
      token: "tok-one",
    });
    await updateBridgeConfig(db, 2, {
      baseUrl: "https://two.example",
      token: "tok-two",
      lastError: "槽位2的错误",
    });
    const one = await getBridgeConfig(db, 1);
    const two = await getBridgeConfig(db, 2);
    expect(one.baseUrl).toBe("https://one.example");
    expect(one.token).toBe("tok-one");
    expect(one.lastError).toBeNull();
    expect(two.baseUrl).toBe("https://two.example");
    expect(two.token).toBe("tok-two");
    expect(two.lastError).toBe("槽位2的错误");
    // 租约按槽位独立：槽位 1 被占不影响槽位 2
    expect(await acquireSyncLease(db, 1, "owner-a")).toBe(true);
    expect(await acquireSyncLease(db, 2, "owner-a")).toBe(true);
    expect(await acquireSyncLease(db, 1, "owner-b")).toBe(false);
    await releaseSyncLease(db, 1, "owner-a");
    expect(await acquireSyncLease(db, 1, "owner-b")).toBe(true);
  });

  test("pairing 归属：存量 null 按槽位 1，'bridge-2' 按槽位 2", async () => {
    expect(slotOfPairingId(null)).toBe(1);
    expect(slotOfPairingId(undefined)).toBe(1);
    expect(slotOfPairingId("bridge-1")).toBe(1);
    expect(slotOfPairingId("bridge-2")).toBe(2);
    expect(pairingIdForSlot(1)).toBe("bridge-1");
    expect(pairingIdForSlot(2)).toBe("bridge-2");
    const { db } = makeDb();
    await insertJob(db, "legacy-null", "text", { prompt: "x" });
    await db
      .update(schema.bridgeJobs)
      .set({ pairingId: null })
      .where(eq(schema.bridgeJobs.jobId, "legacy-null"));
    const legacy = await getBridgeJob(db, "legacy-null");
    expect(effectivePairingId(legacy!)).toBe("bridge-1");
  });

  test("状态机合法边可走、非法边返回 false 不抛错", async () => {
    const { db } = makeDb();
    await insertJob(db, "j1", "text", { prompt: "x" });
    // queued → delivered 非法
    expect(await transitionBridgeJob(db, "j1", ["queued"], "delivered")).toBe(false);
    // queued → working 合法
    expect(await transitionBridgeJob(db, "j1", ["queued"], "working")).toBe(true);
    // working → queued 非法
    expect(await transitionBridgeJob(db, "j1", ["working"], "queued")).toBe(false);
    // fromStatuses 不含当前状态 → false
    expect(await transitionBridgeJob(db, "j1", ["queued"], "done")).toBe(false);
    // working → done → delivered → cleaned 全程合法
    expect(await transitionBridgeJob(db, "j1", ["working"], "done")).toBe(true);
    expect(await transitionBridgeJob(db, "j1", ["done"], "delivered")).toBe(true);
    expect(await transitionBridgeJob(db, "j1", ["delivered"], "cleaned")).toBe(true);
    // cleaned 无出边
    expect(await transitionBridgeJob(db, "j1", ["cleaned"], "failed")).toBe(false);
    // 不存在的任务
    expect(await transitionBridgeJob(db, "nope", ["queued"], "failed")).toBe(false);
    // queued → failed、failed → delivered 合法
    await insertJob(db, "j2", "text", { prompt: "x" });
    expect(await transitionBridgeJob(db, "j2", ["queued"], "failed")).toBe(true);
    expect(await transitionBridgeJob(db, "j2", ["failed"], "delivered")).toBe(true);
    // insert 幂等：同 jobId 再插返回 false
    expect(
      await insertBridgeJob(db, {
        jobId: "j2", kind: "text", localProjectId: null, localNodeId: null,
        pairingId: "bridge-1", payload: "{}",
      }),
    ).toBe(false);
    expect(await countBridgeJobsByStatus(db, "delivered")).toBe(1);
  });

  test("租约：夺取、他人夺不到、释放后可再夺、过期可再夺", async () => {
    const { db } = makeDb();
    expect(await acquireSyncLease(db, 1, "owner-a")).toBe(true);
    expect(await acquireSyncLease(db, 1, "owner-b")).toBe(false);
    await releaseSyncLease(db, 1, "owner-b"); // 不是持有者，释放无效
    expect(await acquireSyncLease(db, 1, "owner-b")).toBe(false);
    await releaseSyncLease(db, 1, "owner-a");
    expect(await acquireSyncLease(db, 1, "owner-b")).toBe(true);
    await updateBridgeConfig(db, 1, { syncLeaseUntil: Date.now() - 1000 });
    expect(await acquireSyncLease(db, 1, "owner-c")).toBe(true);
  });

  test("maskBridgeToken 三形态", () => {
    expect(maskBridgeToken("")).toBe("");
    expect(maskBridgeToken(null)).toBe("");
    expect(maskBridgeToken("abc")).toBe("••••••");
    expect(maskBridgeToken("abcdef")).toBe("••••••");
    expect(maskBridgeToken("abcdefg")).toBe("abc••••fg");
    expect(maskBridgeToken("tok-123456789")).toBe("tok••••89");
  });
});

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

describe("normalizeBridgeBaseUrl", () => {
  test("去尾斜杠、无 scheme 补 https、已有 scheme 不动、空值回空", () => {
    expect(normalizeBridgeBaseUrl("example.com/")).toBe("https://example.com");
    expect(normalizeBridgeBaseUrl("https://a.b///")).toBe("https://a.b");
    expect(normalizeBridgeBaseUrl("http://a.b")).toBe("http://a.b");
    expect(normalizeBridgeBaseUrl("  ")).toBe("");
  });
});

type FetchCall = { url: string; init: RequestInit };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("transport", () => {
  test("getPending 形状过滤与字段归一", async () => {
    const calls: FetchCall[] = [];
    const transport = createBridgeTransport({
      baseUrl: "https://local.example",
      token: "secret-token",
      fetchImpl: async (url, init) => {
        calls.push({ url, init: init ?? {} });
        return jsonResponse({
          jobs: [
            { jobId: "a", kind: "text", payload: { prompt: "hi" } },
            { kind: "text" },
            "junk",
            { jobId: "b", kind: 42, projectId: "p" },
          ],
        });
      },
    });
    const jobs = await transport.getPending();
    expect(jobs.length).toBe(2);
    expect(jobs[0]?.jobId).toBe("a");
    expect(jobs[0]?.payload).toEqual({ prompt: "hi" });
    expect(jobs[1]?.kind).toBe("");
    expect(jobs[1]?.projectId).toBe("p");
    const headers = (calls[0]?.init.headers ?? {}) as Record<string, string>;
    expect(headers["x-bridge-token"]).toBe("secret-token");
    expect(calls[0]?.url).toBe("https://local.example/bridge/pending");
  });

  test("downloadFile 按 Range 分段拼接并校验 Content-Range", async () => {
    const data = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const ranges: string[] = [];
    const transport = createBridgeTransport({
      baseUrl: "https://local.example",
      token: "t",
      chunkSize: 4,
      fetchImpl: async (_url, init) => {
        const range = ((init?.headers ?? {}) as Record<string, string>).Range ?? "";
        ranges.push(range);
        const m = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = Number(m?.[1]);
        const end = Math.min(Number(m?.[2]), data.length - 1);
        return new Response(data.subarray(start, end + 1), {
          status: 206,
          headers: { "content-range": `bytes ${start}-${end}/${data.length}` },
        });
      },
    });
    const out = await transport.downloadFile("proj/file.png");
    expect(Array.from(out)).toEqual(Array.from(data));
    expect(ranges).toEqual(["bytes=0-3", "bytes=4-7", "bytes=8-11"]);
  });

  test("downloadFile 对端回 200 整文件时直接接受", async () => {
    const data = new Uint8Array([9, 8, 7]);
    const transport = createBridgeTransport({
      baseUrl: "https://local.example",
      token: "t",
      chunkSize: 2,
      fetchImpl: async () => new Response(data, { status: 200 }),
    });
    const out = await transport.downloadFile("a/b.bin.png");
    expect(Array.from(out)).toEqual([9, 8, 7]);
  });

  test("postResultMedia 分块头序列、段重试、422 failed 原样返回", async () => {
    const seen: { index: string; total: string; job: string; len: number }[] = [];
    let flaked = false;
    const transport = createBridgeTransport({
      baseUrl: "https://local.example",
      token: "t",
      chunkSize: 4,
      fetchImpl: async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const index = headers["x-chunk-index"];
        if (index === "1" && !flaked) {
          flaked = true;
          throw new TypeError("network down");
        }
        seen.push({
          index: index ?? "",
          total: headers["x-chunk-total"] ?? "",
          job: headers["x-job-id"] ?? "",
          len: (init?.body as Uint8Array).byteLength,
        });
        if (index === "2") return jsonResponse({ status: "done" });
        return jsonResponse({ status: "chunk_received" });
      },
    });
    const reply = await transport.postResultMedia("job-9", {
      fileName: "result.mp4",
      contentType: "video/mp4",
      bytes: new Uint8Array(10),
    });
    expect(reply.status).toBe("done");
    expect(seen.map((s) => s.index)).toEqual(["0", "1", "2"]);
    expect(seen.every((s) => s.total === "3" && s.job === "job-9")).toBe(true);
    expect(seen.map((s) => s.len)).toEqual([4, 4, 2]);

    const failing = createBridgeTransport({
      baseUrl: "https://local.example",
      token: "t",
      chunkSize: 100,
      fetchImpl: async () =>
        jsonResponse({ status: "failed", error: "落地失败原因" }, 422),
    });
    const failedReply = await failing.postResultMedia("job-9", {
      fileName: "r.png",
      contentType: "image/png",
      bytes: new Uint8Array(3),
    });
    expect(failedReply).toEqual({ status: "failed", error: "落地失败原因" });
  });

  test("错误三分类：401 → Auth、网络失败 → Unreachable、503 未配对 → Unreachable", async () => {
    const auth = createBridgeTransport({
      baseUrl: "https://local.example",
      token: "t",
      fetchImpl: async () => new Response("no", { status: 401 }),
    });
    await expect(auth.getPending()).rejects.toBeInstanceOf(BridgeAuthError);

    const down = createBridgeTransport({
      baseUrl: "https://local.example",
      token: "t",
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(down.getPending()).rejects.toBeInstanceOf(BridgeUnreachableError);

    const unpaired = createBridgeTransport({
      baseUrl: "https://local.example",
      token: "t",
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: "bridge_not_configured" }), {
          status: 503,
        }),
    });
    await expect(unpaired.getPending()).rejects.toBeInstanceOf(
      BridgeUnreachableError,
    );
  });
  test("HTTP 5xx（530 隧道断开等）→ Unreachable 且文案不变，历史分类为连接", async () => {
    const tunnelDown = createBridgeTransport({
      baseUrl: "https://local.example",
      token: "t",
      fetchImpl: async () => new Response("error 530", { status: 530 }),
    });
    const err530 = await tunnelDown.getPending().catch((e: unknown) => e);
    expect(err530).toBeInstanceOf(BridgeUnreachableError);
    expect(err530).not.toBeInstanceOf(BridgeAuthError);
    expect(bridgeErrorKind(err530)).toBe("unreachable");
    expect((err530 as Error).message).toBe(
      "本地桥 /bridge/pending 返回 530",
    );

    // 其余出站方法的 5xx 同样归不可达
    const gateway = createBridgeTransport({
      baseUrl: "https://local.example",
      token: "t",
      fetchImpl: async () => new Response("bad gateway", { status: 502 }),
    });
    const errAck = await gateway.ackClaim("job-1").catch((e: unknown) => e);
    expect(errAck).toBeInstanceOf(BridgeUnreachableError);
    const errFail = await gateway.postFail("job-1", "x").catch((e: unknown) => e);
    expect(errFail).toBeInstanceOf(BridgeUnreachableError);
    const errText = await gateway
      .postResultText("job-1", "x")
      .catch((e: unknown) => e);
    expect(errText).toBeInstanceOf(BridgeUnreachableError);
    const errMedia = await gateway
      .postResultMedia("job-1", {
        fileName: "r.png",
        contentType: "image/png",
        bytes: new Uint8Array(3),
      })
      .catch((e: unknown) => e);
    expect(errMedia).toBeInstanceOf(BridgeUnreachableError);
    expect(bridgeErrorKind(new BridgeAuthError("x"))).toBe("auth");
    expect(bridgeErrorKind(new Error("x"))).toBe("other");
  });
});

// ---------------------------------------------------------------------------
// 执行器
// ---------------------------------------------------------------------------

type PrivCall = { name: string; args: Record<string, unknown> };
type FakeCalls = {
  priv: PrivCall[];
  media: { prompt: string; opts: unknown }[];
  inference: { prompt: string; opts: Record<string, unknown> }[];
  spawn: { message: string; opts: Record<string, unknown> }[];
  /** ctx.invalidateQueries() 调用次数：同步空转轮次绝不许通知页面。 */
  invalidate: number;
};

function makeFakeCtx(
  db: Db,
  overrides: {
    readFile?: { dataBase64: string; sizeBytes: number; contentType: string };
    probe?: { width: number | null; height: number | null; durationSeconds: number | null };
    inferenceText?: string;
    spawnOk?: boolean;
  } = {},
): { ctx: Ctx; calls: FakeCalls } {
  const calls: FakeCalls = {
    priv: [],
    media: [],
    inference: [],
    spawn: [],
    invalidate: 0,
  };
  const readFile = overrides.readFile ?? {
    dataBase64: Buffer.from("img").toString("base64"),
    sizeBytes: 3,
    contentType: "image/png",
  };
  const probe = overrides.probe ?? {
    width: 640,
    height: 480,
    durationSeconds: null,
  };
  const ctx = {
    db: () => db,
    spaceDir: "/tmp/fake-space",
    invalidateQueries: () => {
      calls.invalidate += 1;
    },
    executePrivileged: async (contract: unknown, args: Record<string, unknown>) => {
      if (contract === Contracts.ensureJobDir) {
        calls.priv.push({ name: "ensureJobDir", args });
        return { path: `/tmp/jobs/${String(args.dirName)}` };
      }
      if (contract === Contracts.writeJobFile) {
        calls.priv.push({ name: "writeJobFile", args });
        return { path: `/tmp/jobs/${String(args.dirName)}/${String(args.fileName)}` };
      }
      if (contract === Contracts.readJobFile) {
        calls.priv.push({ name: "readJobFile", args });
        return readFile;
      }
      if (contract === Contracts.probeJobFile) {
        calls.priv.push({ name: "probeJobFile", args });
        return probe;
      }
      if (contract === Contracts.mirrorBlobToJobFile) {
        calls.priv.push({ name: "mirrorBlobToJobFile", args });
        return {
          path: `/tmp/jobs/${String(args.dirName)}/${String(args.fileName)}`,
          sizeBytes: 42,
        };
      }
      if (contract === Contracts.convertImageToPng) {
        calls.priv.push({ name: "convertImageToPng", args });
        return { path: `/tmp/jobs/out/${String(args.fileName)}` };
      }
      if (contract === Contracts.shrinkImageForInference) {
        calls.priv.push({ name: "shrinkImageForInference", args });
        return { path: `/tmp/jobs/out/${String(args.fileName)}`, width: 100, height: 50 };
      }
      if (contract === Contracts.deleteJobFile) {
        calls.priv.push({ name: "deleteJobFile", args });
        return { deleted: true };
      }
      if (contract === Contracts.deleteJobDir) {
        calls.priv.push({ name: "deleteJobDir", args });
        return { deleted: true };
      }
      throw new Error("unexpected privileged contract");
    },
    tool: {
      generate_media: async (prompt: string, opts: unknown) => {
        calls.media.push({ prompt, opts });
        return { blobKey: "blob-1", contentType: "image/webp", url: "", bytes: 42 };
      },
    },
    inference: {
      complete: async (prompt: string, opts: Record<string, unknown>) => {
        calls.inference.push({ prompt, opts });
        return { text: overrides.inferenceText ?? "生成正文" };
      },
    },
    agent: {
      spawnTask: async (message: string, opts: Record<string, unknown>) => {
        calls.spawn.push({ message, opts });
        return overrides.spawnOk === false
          ? { ok: false, error: "spawn 被拒" }
          : { ok: true, taskId: "task-1" };
      },
    },
  };
  return { ctx: ctx as unknown as Ctx, calls };
}

function fakeTransport(
  download: (relPath: string) => Promise<Uint8Array>,
): BridgeTransport {
  return {
    baseUrl: "https://local.example",
    getPending: async () => [],
    downloadFile: download,
    ackClaim: async () => ({ status: "ok", error: null }),
    postResultText: async () => ({ status: "done", error: null }),
    postResultMedia: async () => ({ status: "done", error: null }),
    postFail: async () => ({ status: "ok", error: null }),
  } as BridgeTransport;
}

describe("executor: direct-image", () => {
  test("prompt 原样、orientation 按 ratio 宽高机械判断、结果落行", async () => {
    const { db } = makeDb();
    const cases: [string, string][] = [
      ["3:2", "landscape"],
      ["2:3", "portrait"],
      ["1:1", "square"],
      ["garbage", "square"],
    ];
    for (const [ratio, expected] of cases) {
      const jobId = `di-${ratio}`;
      await insertJob(db, jobId, "direct-image", { prompt: "画一只猫", ratio });
      const row = await getBridgeJob(db, jobId);
      const { ctx, calls } = makeFakeCtx(db);
      await executeSyncJob(ctx, db, fakeTransport(async () => new Uint8Array()), row!);
      expect(calls.media.length).toBe(1);
      expect(calls.media[0]?.prompt).toBe("画一只猫");
      expect(calls.media[0]?.opts).toEqual({ orientation: expected });
      const after = await getBridgeJob(db, jobId);
      expect(after?.status).toBe("done");
      expect(after?.resultType).toBe("media");
      expect(after?.resultFileName).toBe("result.webp");
      expect(after?.resultContentType).toBe("image/webp");
      expect(after?.genSize).toBe("640x480"); // fake probe 实测值
    }
    expect(mechanicalOrientation("21:9")).toBe("landscape");
    expect(mechanicalOrientation(null)).toBe("square");
  });
});

describe("executor: text", () => {
  test("inference 包装文本与 system 透传、结果落行", async () => {
    const { db } = makeDb();
    await insertJob(db, "tx-1", "text", {
      prompt: "写一首诗",
      system: "自定义系统提示",
      resultTitle: "诗一首",
    });
    const row = await getBridgeJob(db, "tx-1");
    const { ctx, calls } = makeFakeCtx(db);
    await executeSyncJob(ctx, db, fakeTransport(async () => new Uint8Array()), row!);
    expect(calls.inference.length).toBe(1);
    expect(calls.inference[0]?.prompt).toBe(
      "任务要求：写一首诗\n\n只输出正文，不要解释你的写作过程。",
    );
    expect(calls.inference[0]?.opts.system).toBe("自定义系统提示");
    expect(calls.inference[0]?.opts.timeout_secs).toBe(120);
    const after = await getBridgeJob(db, "tx-1");
    expect(after?.status).toBe("done");
    expect(after?.resultType).toBe("text");
    expect(after?.resultText).toBe("生成正文");
    expect(after?.resultTitle).toBe("诗一首");
  });
});

describe("executor: task-image / task-video", () => {
  const parsedBase: ParsedTaskPayload = {
    prompt: "一只猫",
    targetSize: "1234x777",
    durationSeconds: null,
    refs: [],
  };

  test("spawn 报文含 jobId、从 message 抽出的像素串原样透传、参考路径与作业目录", async () => {
    const { db } = makeDb();
    await insertJob(db, "ti-1", "task-image", {
      message:
        "任务：为YoYo画布的一个节点生成一张图片。\n画幅比例：3:2，确切像素尺寸：1920x1280（宽x高，这是生成服务的真实出图尺寸，生成时请按这个尺寸出图，不要再缩放改尺寸）",
      parsed: {
        prompt: "一只猫",
        refs: [{ kind: "image", title: "参考猫", relPath: "p1/ref.png" }],
      },
    });
    const row = await getBridgeJob(db, "ti-1");
    const { ctx, calls } = makeFakeCtx(db);
    const transport = fakeTransport(async () => new Uint8Array([1, 2, 3]));
    const prepared = await prepareTaskJob(ctx, db, transport, row!);
    expect(prepared.message).toContain("jobId（原样回传，不要改动）：ti-1");
    expect(prepared.message).toContain("目标像素尺寸：1920x1280");
    expect(prepared.message).toContain("生成要求：一只猫");
    expect(prepared.message).toContain("参考图 1（参考猫）：");
    expect(prepared.message).toContain("ref-1.png");
    expect(prepared.message).toContain("作业目录（本任务专属");
    expect(prepared.message).toContain("completeBridgeJob");
    await spawnPreparedTask(ctx, db, row!, prepared.message);
    expect(calls.spawn.length).toBe(1);
    expect(calls.spawn[0]?.opts.expectsAction).toBe("completeBridgeJob");
    expect(calls.spawn[0]?.opts.dedupeKey).toBe("yoyo-bridge-task-image-ti-1");
    const after = await getBridgeJob(db, "ti-1");
    expect(after?.status).toBe("working");
  });

  test("message 无像素串 → 永久失败 payload_missing_target_size", async () => {
    expect(extractTargetSize("画幅比例：3:2，确切像素尺寸：1920x1280（宽x高）")).toBe("1920x1280");
    expect(extractTargetSize("画幅比例：auto（尺寸自适应）")).toBeNull();
    expect(extractTargetSize(undefined)).toBeNull();
    const { db } = makeDb();
    await insertJob(db, "ti-2", "task-image", {
      message: "任务：生成一张图片（报文里没有尺寸行）",
      parsed: { prompt: "x", refs: [] },
    });
    const row = await getBridgeJob(db, "ti-2");
    const check = parseTaskPayload(row!);
    expect("error" in check && check.error).toBe("payload_missing_target_size");
    const { ctx } = makeFakeCtx(db);
    await expect(
      prepareTaskJob(ctx, db, fakeTransport(async () => new Uint8Array()), row!),
    ).rejects.toBeInstanceOf(PermanentJobError);
  });

  test("视频时长原样透传不钳制；缺失时不写时长行", () => {
    const row = {
      jobId: "tv-1",
      kind: "task-video",
    } as Parameters<typeof buildTaskMessage>[0];
    const withDuration = buildTaskMessage(
      row,
      { ...parsedBase, durationSeconds: 45 },
      "/tmp/jobs/job-tv-1",
      [],
    );
    expect(withDuration).toContain("目标时长：约 45 秒");
    expect(withDuration).toContain("视频提示词：一只猫");
    const without = buildTaskMessage(row, parsedBase, "/tmp/jobs/job-tv-1", []);
    expect(without).not.toContain("目标时长");
  });

  test("参考 relPath 为 null → 永久失败并点名文件", async () => {
    const { db } = makeDb();
    await insertJob(db, "ti-3", "task-image", {
      message: "确切像素尺寸：100x100",
      parsed: {
        prompt: "x",
        refs: [{ kind: "image", title: "断链图", relPath: null }],
      },
    });
    const row = await getBridgeJob(db, "ti-3");
    const { ctx } = makeFakeCtx(db);
    await expect(
      prepareTaskJob(ctx, db, fakeTransport(async () => new Uint8Array()), row!),
    ).rejects.toThrow("参考文件「断链图」缺少本地路径，无法取回");
  });
});

describe("executor: prompt-reverse", () => {
  test("relPath 提取：正斜杠/反斜杠可提取，截不到为 null 且校验判永久失败", async () => {
    expect(
      extractReverseRelPath("/home/u/yoyo-canvas-projects/p1/img.png"),
    ).toBe("p1/img.png");
    expect(
      extractReverseRelPath("C:\\x\\yoyo-canvas-projects\\p1\\img.png"),
    ).toBe("p1/img.png");
    expect(extractReverseRelPath("/somewhere/else/img.png")).toBeNull();
    const { db } = makeDb();
    await insertJob(db, "pr-bad", "prompt-reverse", {
      prompt: "逆推",
      imageFilePath: "/no/marker/here.png",
    });
    const row = await getBridgeJob(db, "pr-bad");
    expect(validateSyncPayload(row!)).toContain("无法从本地图片路径中提取相对路径");
  });

  test("全程：下载→入目录→inference 带图、prompt 原样、结果落行", async () => {
    const { db } = makeDb();
    await insertJob(db, "pr-1", "prompt-reverse", {
      prompt: "请逆推这张图",
      imageFilePath: "/home/u/yoyo-canvas-projects/p1/img.png",
      resultTitle: "逆推结果",
    });
    const row = await getBridgeJob(db, "pr-1");
    const { ctx, calls } = makeFakeCtx(db);
    let downloadedRel = "";
    const transport = fakeTransport(async (relPath) => {
      downloadedRel = relPath;
      return new Uint8Array([5, 5]);
    });
    await executeSyncJob(ctx, db, transport, row!);
    expect(downloadedRel).toBe("p1/img.png");
    expect(calls.inference.length).toBe(1);
    expect(calls.inference[0]?.prompt).toBe("请逆推这张图");
    const images = calls.inference[0]?.opts.images as { mimeType: string }[];
    expect(images[0]?.mimeType).toBe("image/png");
    const after = await getBridgeJob(db, "pr-1");
    expect(after?.status).toBe("done");
    expect(after?.resultType).toBe("text");
    expect(after?.resultTitle).toBe("逆推结果");
  });
});

describe("对账：本地已取消的 queued 孤儿行", () => {
  test("不在本地 pending 且超过宽限期 → 结算 failed 并写明原因；在列或宽限期内不动", async () => {
    const { db } = makeDb();
    await insertJob(db, "orphan-1", "task-video", { parsed: { prompt: "x" } });
    await insertJob(db, "still-offered", "text", { prompt: "x" });
    await insertJob(db, "fresh-orphan", "text", { prompt: "x" });
    const old = Date.now() - 120_000;
    await db
      .update(schema.bridgeJobs)
      .set({ updatedAt: old })
      .where(eq(schema.bridgeJobs.jobId, "orphan-1"));
    await db
      .update(schema.bridgeJobs)
      .set({ updatedAt: old })
      .where(eq(schema.bridgeJobs.jobId, "still-offered"));
    await reconcileOrphanedQueued(db, 1, new Set(["still-offered"]));
    const orphan = await getBridgeJob(db, "orphan-1");
    expect(orphan?.status).toBe("failed");
    expect(orphan?.error).toBe(ORPHANED_QUEUED_ERROR);
    expect((await getBridgeJob(db, "still-offered"))?.status).toBe("queued");
    expect((await getBridgeJob(db, "fresh-orphan"))?.status).toBe("queued");
    // 已结算的行不会被重复处理
    await reconcileOrphanedQueued(db, 1, new Set());
    expect((await getBridgeJob(db, "orphan-1"))?.status).toBe("failed");
  });

  test("跨槽位隔离：配对 1 的对账绝不结算配对 2 的 queued 行，反之亦然", async () => {
    const { db } = makeDb();
    await insertJob(db, "slot1-orphan", "text", { prompt: "x" }, 1);
    await insertJob(db, "slot2-orphan", "text", { prompt: "x" }, 2);
    const old = Date.now() - 120_000;
    await db
      .update(schema.bridgeJobs)
      .set({ updatedAt: old })
      .where(eq(schema.bridgeJobs.status, "queued"));
    // 配对 1 全量轮：本轮 pending 为空 → 只结算配对 1 自己的孤儿行
    await reconcileOrphanedQueued(db, 1, new Set());
    expect((await getBridgeJob(db, "slot1-orphan"))?.status).toBe("failed");
    expect((await getBridgeJob(db, "slot2-orphan"))?.status).toBe("queued");
    // 配对 2 全量轮才结算配对 2 的
    await reconcileOrphanedQueued(db, 2, new Set());
    expect((await getBridgeJob(db, "slot2-orphan"))?.status).toBe("failed");
  });

  test("全量同步端到端：孤儿行结算后经 fail 回送走到 cleaned", async () => {
    const { db } = makeDb();
    const failPosts: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/bridge/pending") {
          return jsonResponse({ jobs: [] });
        }
        if (url.pathname === "/bridge/fail") {
          const body = (await req.json()) as { jobId?: string };
          failPosts.push(body.jobId ?? "");
          return jsonResponse({ status: "ok" });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      await updateBridgeConfig(db, 1, {
        baseUrl: `http://127.0.0.1:${server.port}`,
        token: "tok-e2e",
      });
      await insertJob(db, "orphan-e2e", "task-video", {
        parsed: { prompt: "x" },
      });
      await db
        .update(schema.bridgeJobs)
        .set({ updatedAt: Date.now() - 120_000 })
        .where(eq(schema.bridgeJobs.jobId, "orphan-e2e"));
      const { ctx } = makeFakeCtx(db);
      const res = await Actions.bridgeSync.handler(ctx, {});
      expect(res.status).toBe("ok");
      expect(res.failed).toBe(1);
      expect(res.delivered).toBe(1);
      expect(res.cleaned).toBe(1);
      expect(failPosts).toEqual(["orphan-e2e"]);
      const row = await getBridgeJob(db, "orphan-e2e");
      expect(row?.status).toBe("cleaned");
      expect(row?.error).toBe(ORPHANED_QUEUED_ERROR);
      expect(zeroCounts()).toEqual({
        claimed: 0, dispatched: 0, delivered: 0, cleaned: 0, failed: 0,
        expired: 0,
      });
    } finally {
      server.stop(true);
    }
  });
});

describe("同步空转", () => {
  test("未配置时 bridgeSync / bridgeFastSync 回 skipped/not_configured 不抛错", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    const full = await Actions.bridgeSync.handler(ctx, {});
    expect(full).toEqual({
      status: "skipped",
      reason: "not_configured",
      claimed: 0,
      dispatched: 0,
      delivered: 0,
      cleaned: 0,
      failed: 0,
      expired: 0,
    });
    const fast = await Actions.bridgeFastSync.handler(ctx, {});
    expect(fast.status).toBe("skipped");
    expect(fast.reason).toBe("not_configured");
  });
});

// ---------------------------------------------------------------------------
// 同步失效通知：只有真改变了页面显示状态的轮次才 invalidateQueries。
// 两个同步定时任务都是 5 秒一轮，空转轮次若也通知，服务端失效
// 会绕过页面自己的放慢轮询，每 5 秒强制整页重拉重渲染（整页一闪）。
// ---------------------------------------------------------------------------

describe("同步失效通知", () => {
  test("已配对但无在途任务：快同步空手回 skipped/no_change 且不通知页面", async () => {
    const { db } = makeDb();
    await updateBridgeConfig(db, 1, {
      baseUrl: deadLocalUrl(),
      token: "tok-dead",
      lastOnlineAt: Date.now() - 3_600_000,
      lastError: "本地桥不可达：旧错误",
      lastErrorAt: Date.now() - 5_000,
    });
    const { ctx, calls } = makeFakeCtx(db);
    for (let round = 0; round < 3; round += 1) {
      const res = await Actions.bridgeFastSync.handler(ctx, {});
      expect(res.status).toBe("skipped");
      expect(res.reason).toBe("no_change");
      expect(res.claimed + res.dispatched + res.delivered).toBe(0);
    }
    expect(calls.invalidate).toBe(0);
  });

  test("全量轮连接成功但无任务无变化不通知；连接恢复（翻转+错误清除）通知一次", async () => {
    const { db } = makeDb();
    const server = makeFakeLocalServer({ failPosts: [] });
    try {
      await updateBridgeConfig(db, 1, {
        baseUrl: `http://127.0.0.1:${server.port}`,
        token: "tok-live",
        lastOnlineAt: Date.now(),
        lastError: null,
        lastErrorAt: null,
      });
      const { ctx, calls } = makeFakeCtx(db);
      // 已连接、无新任务：只刷新 lastOnlineAt 心跳，不算显示变化
      const idle = await Actions.bridgeSync.handler(ctx, {});
      expect(idle.status).toBe("ok");
      expect(calls.invalidate).toBe(0);
      // 模拟断线已久后恢复：连接翻转 + 错误文本清除 → 通知一次
      await updateBridgeConfig(db, 1, {
        lastOnlineAt: Date.now() - 3_600_000,
        lastError: "本地桥不可达：旧错误",
        lastErrorAt: Date.now() - 60_000,
      });
      const recovered = await Actions.bridgeSync.handler(ctx, {});
      expect(recovered.status).toBe("ok");
      expect(calls.invalidate).toBe(1);
      // 恢复后继续空转：不再通知
      const idleAgain = await Actions.bridgeSync.handler(ctx, {});
      expect(idleAgain.status).toBe("ok");
      expect(calls.invalidate).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("全量轮不可达：错误文本首次出现通知一次，同文重复不再通知", async () => {
    const { db } = makeDb();
    await updateBridgeConfig(db, 1, {
      baseUrl: deadLocalUrl(),
      token: "tok-dead",
      lastOnlineAt: Date.now() - 3_600_000,
      lastError: null,
      lastErrorAt: null,
    });
    const { ctx, calls } = makeFakeCtx(db);
    const first = await Actions.bridgeSync.handler(ctx, {});
    expect(first.status).toBe("skipped");
    expect(first.reason).toBe("local_unreachable");
    expect(calls.invalidate).toBe(1);
    const firstErrorAt = (await getBridgeConfig(db, 1)).lastErrorAt;
    expect(firstErrorAt).not.toBeNull();
    // 同一条错误连着失败：写侧去抖，lastErrorAt 停在首次出现
    // 的时刻不重写，显示没变，不通知页面。
    for (let round = 0; round < 2; round += 1) {
      const again = await Actions.bridgeSync.handler(ctx, {});
      expect(again.status).toBe("skipped");
      expect(again.reason).toBe("local_unreachable");
    }
    expect((await getBridgeConfig(db, 1)).lastErrorAt).toBe(firstErrorAt);
    expect(calls.invalidate).toBe(1);
  });

  test("快同步真回送了任务才通知；回送完再空转不通知", async () => {
    const { db } = makeDb();
    const failPosts: string[] = [];
    const server = makeFakeLocalServer({ failPosts });
    try {
      await updateBridgeConfig(db, 1, {
        baseUrl: `http://127.0.0.1:${server.port}`,
        token: "tok-live",
      });
      await insertJob(db, "fail-notify", "text", { prompt: "x" }, 1);
      await transitionBridgeJob(db, "fail-notify", ["queued"], "failed", {
        error: "生成失败",
      });
      const { ctx, calls } = makeFakeCtx(db);
      const res = await Actions.bridgeFastSync.handler(ctx, {});
      expect(res.status).toBe("ok");
      expect(res.delivered).toBe(1);
      expect(failPosts).toEqual(["fail-notify"]);
      expect(calls.invalidate).toBe(1);
      const idle = await Actions.bridgeFastSync.handler(ctx, {});
      expect(idle.status).toBe("skipped");
      expect(idle.reason).toBe("no_change");
      expect(calls.invalidate).toBe(1);
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 源头修抖动：槽位错误状态写侧去抖。同一条错误连着失败多少轮都只记
// 首次出现的时刻，整行不重写；成功轮次在整轮无错误时才在轮末清除
// 错误状态，claim/回送错误连败时不被「先清后记」刷出新时刻。
// ---------------------------------------------------------------------------

describe("源头修抖动：recordSlotError / clearSlotError / recordSlotOnline", () => {
  test("同文重复不写行：lastErrorAt 与 updatedAt 都停在首次", async () => {
    const { db } = makeDb();
    const t0 = 1_700_000_000_000;
    expect(await recordSlotError(db, 1, "unreachable", "本地桥不可达（HTTP 530）", t0)).toBe(
      true,
    );
    const first = await getBridgeConfig(db, 1);
    expect(first.lastError).toBe("本地桥不可达（HTTP 530）");
    expect(first.lastErrorAt).toBe(t0);
    // 之后每 5 秒一轮同文失败：全部 no-op，整行不动。
    for (let round = 1; round <= 12; round += 1) {
      expect(
        await recordSlotError(
          db,
          1,
          "unreachable",
          "本地桥不可达（HTTP 530）",
          t0 + round * 5_000,
        ),
      ).toBe(false);
    }
    const after = await getBridgeConfig(db, 1);
    expect(after.lastErrorAt).toBe(t0);
    expect(after.updatedAt).toBe(first.updatedAt);
    // 另一槽位不受影响。
    expect((await getBridgeConfig(db, 2)).lastError).toBeNull();
  });

  test("新文本记新时刻；清除后再同文是新错误、记新时刻", async () => {
    const { db } = makeDb();
    const t0 = 1_700_000_000_000;
    await recordSlotError(db, 1, "unreachable", "错误甲", t0);
    expect(await recordSlotError(db, 1, "unreachable", "错误乙", t0 + 5_000)).toBe(true);
    let config = await getBridgeConfig(db, 1);
    expect(config.lastError).toBe("错误乙");
    expect(config.lastErrorAt).toBe(t0 + 5_000);
    // 恢复清除；已清除时再清是 no-op。
    expect(await clearSlotError(db, 1)).toBe(true);
    config = await getBridgeConfig(db, 1);
    expect(config.lastError).toBeNull();
    expect(config.lastErrorAt).toBeNull();
    const clearedUpdatedAt = config.updatedAt;
    expect(await clearSlotError(db, 1)).toBe(false);
    expect((await getBridgeConfig(db, 1)).updatedAt).toBe(clearedUpdatedAt);
    // 清除后同一文本再出现：新一轮错误状态，记新时刻。
    expect(await recordSlotError(db, 1, "unreachable", "错误乙", t0 + 60_000)).toBe(true);
    expect((await getBridgeConfig(db, 1)).lastErrorAt).toBe(t0 + 60_000);
  });

  test("同文但时刻缺失（存量不一致行）补记时刻", async () => {
    const { db } = makeDb();
    await updateBridgeConfig(db, 1, {
      lastError: "旧错误",
      lastErrorAt: null,
    });
    const t0 = 1_700_000_000_000;
    expect(await recordSlotError(db, 1, "unreachable", "旧错误", t0)).toBe(true);
    expect((await getBridgeConfig(db, 1)).lastErrorAt).toBe(t0);
  });

  test("recordSlotOnline 只动心跳，不清错误状态", async () => {
    const { db } = makeDb();
    const t0 = 1_700_000_000_000;
    await recordSlotError(db, 1, "unreachable", "claim 失败", t0);
    await recordSlotOnline(db, 1, t0 + 5_000);
    const config = await getBridgeConfig(db, 1);
    expect(config.lastOnlineAt).toBe(t0 + 5_000);
    expect(config.lastError).toBe("claim 失败");
    expect(config.lastErrorAt).toBe(t0);
  });

  test("claim 连败（ack 500）多轮：错误时刻不抖、不重复通知；恢复后轮末清错误", async () => {
    const { db } = makeDb();
    let ackFails = true;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/bridge/pending") {
          return jsonResponse({
            jobs: ackFails
              ? [
                  {
                    jobId: "ack-fail-job",
                    kind: "text",
                    projectId: "lp",
                    nodeId: "ln",
                    payload: { prompt: "x" },
                  },
                ]
              : [],
          });
        }
        if (url.pathname === "/bridge/ack-claim") {
          return ackFails
            ? new Response("boom", { status: 500 })
            : jsonResponse({ status: "ok" });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      await updateBridgeConfig(db, 1, {
        baseUrl: `http://127.0.0.1:${server.port}`,
        token: "tok-ack-123",
      });
      const { ctx, calls } = makeFakeCtx(db);
      const first = await Actions.bridgeSync.handler(ctx, {});
      expect(first.status).toBe("ok");
      const firstConfig = await getBridgeConfig(db, 1);
      expect(firstConfig.lastError).toContain("ack-claim");
      expect(firstConfig.lastErrorAt).not.toBeNull();
      const invalidateAfterFirst = calls.invalidate;
      // 后续轮次 getPending 成功（心跳前进）但 ack 同文连败：
      // 错误状态不被先清后记，时刻停在首次，页面不被重复通知。
      for (let round = 0; round < 3; round += 1) {
        const again = await Actions.bridgeSync.handler(ctx, {});
        expect(again.status).toBe("ok");
      }
      const after = await getBridgeConfig(db, 1);
      expect(after.lastError).toBe(firstConfig.lastError);
      expect(after.lastErrorAt).toBe(firstConfig.lastErrorAt);
      expect(calls.invalidate).toBe(invalidateAfterFirst);
      // 恢复：pending 为空、整轮无错误 → 轮末清错误状态并通知一次。
      ackFails = false;
      const recovered = await Actions.bridgeSync.handler(ctx, {});
      expect(recovered.status).toBe("ok");
      const cleared = await getBridgeConfig(db, 1);
      expect(cleared.lastError).toBeNull();
      expect(cleared.lastErrorAt).toBeNull();
      expect(calls.invalidate).toBe(invalidateAfterFirst + 1);
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 双配对槽位：配置动作 / 状态 / 回送路由 / 单槽位故障隔离
// ---------------------------------------------------------------------------

describe("双配对：bridgeSetConfig 按槽位作用", () => {
  test("保存与清除只作用于目标槽位；缺省 slot 兼容旧调用走槽位 1", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    // 保存会探活：用死地址（不可达保存带警告），不走真网络。
    const url1 = deadLocalUrl();
    const url2 = deadLocalUrl();
    const url2b = deadLocalUrl();
    // 旧调用（无 slot）→ 槽位 1
    const saved1 = await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: url1,
      token: "tok-one-123",
    });
    expect(saved1.slot).toBe(1);
    expect(saved1.configured).toBe(true);
    // 槽位 2 独立保存
    const saved2 = await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: url2,
      token: "tok-two-456",
      slot: 2,
    });
    expect(saved2.slot).toBe(2);
    expect(saved2.baseUrl).toBe(url2);
    expect(saved2.tokenMasked).toBe("tok••••56");
    expect((await getBridgeConfig(db, 1)).baseUrl).toBe(url1);
    expect((await getBridgeConfig(db, 1)).token).toBe("tok-one-123");
    expect((await getBridgeConfig(db, 2)).token).toBe("tok-two-456");
    // 令牌留空 = 不改该槽位令牌
    await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: url2b,
      slot: 2,
    });
    expect((await getBridgeConfig(db, 2)).baseUrl).toBe(url2b);
    expect((await getBridgeConfig(db, 2)).token).toBe("tok-two-456");
    // 清除槽位 2 不影响槽位 1
    const cleared = await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: "",
      clear: true,
      slot: 2,
    });
    expect(cleared.configured).toBe(false);
    expect((await getBridgeConfig(db, 2)).baseUrl).toBe("");
    expect((await getBridgeConfig(db, 2)).token).toBe("");
    expect((await getBridgeConfig(db, 1)).baseUrl).toBe(url1);
    expect((await getBridgeConfig(db, 1)).token).toBe("tok-one-123");
  });

  test("bridgeStatus：pairings 两槽位齐全，顶层字段等同配对 1，recentJobs 带 pairing", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    await updateBridgeConfig(db, 1, {
      baseUrl: "https://one.example",
      token: "tok-one-123",
    });
    await updateBridgeConfig(db, 2, {
      baseUrl: "https://two.example",
      token: "tok-two-456",
    });
    await insertJob(db, "job-slot2", "text", { prompt: "x" }, 2);
    await insertJob(db, "job-legacy", "text", { prompt: "x" }, 1);
    await db
      .update(schema.bridgeJobs)
      .set({ pairingId: null })
      .where(eq(schema.bridgeJobs.jobId, "job-legacy"));
    const status = await Actions.bridgeStatus.handler(ctx, {});
    expect(status.pairings.length).toBe(2);
    expect(status.pairings[0]?.slot).toBe(1);
    expect(status.pairings[0]?.baseUrl).toBe("https://one.example");
    expect(status.pairings[0]?.tokenMasked).toBe("tok••••23");
    expect(status.pairings[1]?.slot).toBe(2);
    expect(status.pairings[1]?.configured).toBe(true);
    expect(status.pairings[1]?.baseUrl).toBe("https://two.example");
    // 顶层兼容字段 = 配对 1
    expect(status.configured).toBe(true);
    expect(status.baseUrl).toBe("https://one.example");
    expect(status.tokenMasked).toBe("tok••••23");
    const byId = new Map(status.recentJobs.map((j) => [j.jobId, j.pairing]));
    expect(byId.get("job-slot2")).toBe(2);
    expect(byId.get("job-legacy")).toBe(1);
  });
});

/** 起一个假本地桥端：记录 fail 回送，可选在 pending 里挂一个任务。 */
function makeFakeLocalServer(opts: {
  pendingJobs?: unknown[];
  failPosts: string[];
}) {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/bridge/pending") {
        return jsonResponse({ jobs: opts.pendingJobs ?? [] });
      }
      if (url.pathname === "/bridge/ack-claim") {
        return jsonResponse({ status: "ok" });
      }
      if (url.pathname === "/bridge/result") {
        return jsonResponse({ status: "done" });
      }
      if (url.pathname === "/bridge/fail") {
        const body = (await req.json()) as { jobId?: string };
        opts.failPosts.push(body.jobId ?? "");
        return jsonResponse({ status: "ok" });
      }
      return new Response("not found", { status: 404 });
    },
  });
}

/** 假本地桥端（带令牌校验）：opts.token 给定时 x-bridge-token
 * 不符回 401；记录每次请求路径与 fail 回送，供恢复探活等
 * 测试断言「发了几次请求、回送了哪单」。 */
function makeFakeBridgeServer(
  opts: {
    token?: string;
    pendingJobs?: unknown[];
    failPosts?: string[];
    requests?: string[];
  } = {},
) {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      opts.requests?.push(url.pathname);
      if (
        opts.token !== undefined &&
        req.headers.get("x-bridge-token") !== opts.token
      ) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      if (url.pathname === "/bridge/pending") {
        return jsonResponse({ jobs: opts.pendingJobs ?? [] });
      }
      if (url.pathname === "/bridge/ack-claim") {
        return jsonResponse({ status: "ok" });
      }
      if (url.pathname === "/bridge/result") {
        return jsonResponse({ status: "done" });
      }
      if (url.pathname === "/bridge/fail") {
        const body = (await req.json()) as { jobId?: string };
        opts.failPosts?.push(body.jobId ?? "");
        return jsonResponse({ status: "ok" });
      }
      return new Response("not found", { status: 404 });
    },
  });
}

/** 占一个端口再释放，得到一个确定没人监听的死地址。 */
function deadLocalUrl(): string {
  const dead = Bun.serve({ port: 0, fetch: () => new Response("x") });
  const port = dead.port;
  dead.stop(true);
  return `http://127.0.0.1:${port}`;
}

describe("双配对：在途回送按所属槽位路由", () => {
  test("两槽位各有一个 failed 任务 → 各经自己槽位的端点回送并清理", async () => {
    const { db } = makeDb();
    const failA: string[] = [];
    const failB: string[] = [];
    const serverA = makeFakeLocalServer({ failPosts: failA });
    const serverB = makeFakeLocalServer({ failPosts: failB });
    try {
      await updateBridgeConfig(db, 1, {
        baseUrl: `http://127.0.0.1:${serverA.port}`,
        token: "tok-a",
      });
      await updateBridgeConfig(db, 2, {
        baseUrl: `http://127.0.0.1:${serverB.port}`,
        token: "tok-b",
      });
      await insertJob(db, "fail-slot1", "text", { prompt: "x" }, 1);
      await insertJob(db, "fail-slot2", "text", { prompt: "x" }, 2);
      await transitionBridgeJob(db, "fail-slot1", ["queued"], "failed", {
        error: "槽位1失败",
      });
      await transitionBridgeJob(db, "fail-slot2", ["queued"], "failed", {
        error: "槽位2失败",
      });
      const { ctx } = makeFakeCtx(db);
      const res = await Actions.bridgeFastSync.handler(ctx, {});
      expect(res.status).toBe("ok");
      expect(failA).toEqual(["fail-slot1"]);
      expect(failB).toEqual(["fail-slot2"]);
      expect((await getBridgeJob(db, "fail-slot1"))?.status).toBe("cleaned");
      expect((await getBridgeJob(db, "fail-slot2"))?.status).toBe("cleaned");
    } finally {
      serverA.stop(true);
      serverB.stop(true);
    }
  });

  test("一槽位不可达：错误只记该槽位，另一槽位仍能领取、执行与回送", async () => {
    const { db } = makeDb();
    // 先占一个端口再释放，得到一个确定没人监听的地址当死槽位。
    const dead = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const deadPort = dead.port;
    dead.stop(true);
    const failB: string[] = [];
    const serverB = makeFakeLocalServer({
      failPosts: failB,
      pendingJobs: [
        {
          jobId: "s2-text-job",
          kind: "text",
          projectId: "p2",
          nodeId: "n2",
          payload: { prompt: "写一句槽位2的话" },
        },
      ],
    });
    try {
      await updateBridgeConfig(db, 1, {
        baseUrl: `http://127.0.0.1:${deadPort}`,
        token: "tok-dead",
      });
      await updateBridgeConfig(db, 2, {
        baseUrl: `http://127.0.0.1:${serverB.port}`,
        token: "tok-b",
      });
      const { ctx, calls } = makeFakeCtx(db);
      const res = await Actions.bridgeSync.handler(ctx, {});
      // 槽位 2 正常跑完 → 整轮 ok；槽位 1 的失败不拖垮它
      expect(res.status).toBe("ok");
      expect(res.claimed).toBe(1);
      expect(res.dispatched).toBe(1);
      expect(res.delivered).toBe(1);
      expect(res.cleaned).toBe(1);
      expect(calls.inference.length).toBe(1);
      const row = await getBridgeJob(db, "s2-text-job");
      expect(row?.pairingId).toBe("bridge-2");
      expect(row?.status).toBe("cleaned");
      // 错误只落在槽位 1 自己的 config 行；槽位 2 干净且在线时间已更新
      const cfg1 = await getBridgeConfig(db, 1);
      expect(cfg1.lastError).not.toBeNull();
      expect(cfg1.lastOnlineAt).toBeNull();
      const cfg2 = await getBridgeConfig(db, 2);
      expect(cfg2.lastError).toBeNull();
      expect(cfg2.lastOnlineAt).not.toBeNull();
    } finally {
      serverB.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 配对迁移：bridgeMovePairing
// ---------------------------------------------------------------------------

describe("配对迁移：bridgeMovePairing", () => {
  test("迁移后目标槽位配置与源原值一致、源槽位清空、响应不含令牌原文", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    // 源槽位带完整的在线/错误/租约状态，验证迁移时目标被重置、源被清零
    await updateBridgeConfig(db, 1, {
      baseUrl: "https://home.example",
      token: "tok-move-secret-789",
      lastOnlineAt: 111_000,
      lastError: "旧错误",
      lastErrorAt: 112_000,
      syncLeaseUntil: Date.now() + 60_000,
      syncLeaseOwner: "owner-1",
    });
    // 目标槽位先放一个旧配对，验证被整体覆盖
    await updateBridgeConfig(db, 2, {
      baseUrl: "https://stale.example",
      token: "tok-stale-000",
      lastOnlineAt: 222_000,
      lastError: "目标旧错误",
      lastErrorAt: 223_000,
    });
    // 一条槽位 1 的任务记录：迁移不得改动任务归属
    await insertJob(db, "job-before-move", "text", { prompt: "x" }, 1);

    const res = await Actions.bridgeMovePairing.handler(ctx, {
      fromSlot: 1,
      toSlot: 2,
    });

    // 目标槽位：地址与令牌与源原值逐字一致（测试库内断言原文）
    const target = await getBridgeConfig(db, 2);
    expect(target.baseUrl).toBe("https://home.example");
    expect(target.token).toBe("tok-move-secret-789");
    // 目标的在线/错误/租约全部清零重置
    expect(target.lastOnlineAt).toBeNull();
    expect(target.lastError).toBeNull();
    expect(target.lastErrorAt).toBeNull();
    expect(target.syncLeaseUntil).toBeNull();
    expect(target.syncLeaseOwner).toBeNull();

    // 源槽位（clearFrom 缺省 true）：清回未配对，状态一并清零
    const source = await getBridgeConfig(db, 1);
    expect(source.baseUrl).toBe("");
    expect(source.token).toBe("");
    expect(source.lastOnlineAt).toBeNull();
    expect(source.lastError).toBeNull();
    expect(source.lastErrorAt).toBeNull();
    expect(source.syncLeaseUntil).toBeNull();
    expect(source.syncLeaseOwner).toBeNull();

    // 任务归属不动
    const job = await getBridgeJob(db, "job-before-move");
    expect(job?.pairingId).toBe("bridge-1");

    // 响应只带掩码，任何位置不出现令牌原文
    expect(res.from).toEqual({
      slot: 1,
      label: "",
      configured: false,
      baseUrl: "",
      tokenMasked: "",
    });
    expect(res.to).toEqual({
      slot: 2,
      label: "",
      configured: true,
      baseUrl: "https://home.example",
      tokenMasked: "tok••••89",
    });
    expect(JSON.stringify(res)).not.toContain("tok-move-secret-789");
    expect(JSON.stringify(res)).not.toContain("tok-stale-000");
  });

  test("clearFrom=false 时源槽位保留原配对", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    await updateBridgeConfig(db, 2, {
      baseUrl: "https://two.example",
      token: "tok-two-keep",
    });
    const res = await Actions.bridgeMovePairing.handler(ctx, {
      fromSlot: 2,
      toSlot: 1,
      clearFrom: false,
    });
    expect(res.from.configured).toBe(true);
    expect(res.to.configured).toBe(true);
    expect((await getBridgeConfig(db, 2)).token).toBe("tok-two-keep");
    expect((await getBridgeConfig(db, 1)).baseUrl).toBe("https://two.example");
    expect((await getBridgeConfig(db, 1)).token).toBe("tok-two-keep");
  });

  test("源槽位未配对时拒绝；源与目标相同也拒绝", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    await expect(
      Actions.bridgeMovePairing.handler(ctx, { fromSlot: 1, toSlot: 2 }),
    ).rejects.toThrow("未配对");
    await updateBridgeConfig(db, 1, {
      baseUrl: "https://one.example",
      token: "tok-one-123",
    });
    await expect(
      Actions.bridgeMovePairing.handler(ctx, { fromSlot: 1, toSlot: 1 }),
    ).rejects.toThrow("不能相同");
    // 拒绝后源配对原样保留
    expect((await getBridgeConfig(db, 1)).token).toBe("tok-one-123");
  });
});

// ---------------------------------------------------------------------------
// 配对改名：label 按槽位独立
// ---------------------------------------------------------------------------

describe("配对改名：label 按槽位独立", () => {
  test("两槽位分别改名互不影响；未配对槽位可只改名；状态带 label 原文", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    // 槽位 1：配对保存时一并改名，首尾空白保存时去掉
    const saved1 = await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: deadLocalUrl(),
      token: "tok-one-123",
      label: "  家里电脑  ",
    });
    expect(saved1.label).toBe("家里电脑");
    // 槽位 2：未配对，只改名（label-only 调用，不要求地址/令牌）
    const renamed2 = await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: "",
      label: "公司画布",
      slot: 2,
    });
    expect(renamed2.configured).toBe(false);
    expect(renamed2.label).toBe("公司画布");
    // 两槽位各存各的，互不影响
    expect((await getBridgeConfig(db, 1)).label).toBe("家里电脑");
    expect((await getBridgeConfig(db, 2)).label).toBe("公司画布");
    expect((await getBridgeConfig(db, 2)).baseUrl).toBe("");
    // bridgeStatus 的 pairings 带出 label 原文
    const status = await Actions.bridgeStatus.handler(ctx, {});
    expect(status.pairings[0]?.label).toBe("家里电脑");
    expect(status.pairings[1]?.label).toBe("公司画布");
  });

  test("不带 label 的保存不动已有名字；传空 label 清掉名字恢复缺省", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    const urlB = deadLocalUrl();
    await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: deadLocalUrl(),
      token: "tok-one-123",
      label: "旧名字",
    });
    // 改地址不带 label → 名字保留
    await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: urlB,
    });
    expect((await getBridgeConfig(db, 1)).baseUrl).toBe(urlB);
    expect((await getBridgeConfig(db, 1)).label).toBe("旧名字");
    // 传空字符串 label → 名字清掉（显示名回落缺省「配对 1」）
    const cleared = await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: urlB,
      label: "",
    });
    expect(cleared.label).toBe("");
    expect((await getBridgeConfig(db, 1)).label).toBe("");
    // 纯空白 label 同样清掉
    await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: urlB,
      label: "临时名",
    });
    await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: urlB,
      label: "   ",
    });
    expect((await getBridgeConfig(db, 1)).label).toBe("");
  });

  test("clear 清除配对时名字一并清掉，另一槽位的名字不受影响", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    const url2 = deadLocalUrl();
    await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: deadLocalUrl(),
      token: "tok-one-123",
      label: "名字一",
    });
    await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: url2,
      token: "tok-two-456",
      label: "名字二",
      slot: 2,
    });
    const cleared = await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: "",
      clear: true,
      slot: 1,
    });
    expect(cleared.label).toBe("");
    const slot1 = await getBridgeConfig(db, 1);
    expect(slot1.label).toBe("");
    expect(slot1.baseUrl).toBe("");
    expect(slot1.token).toBe("");
    const slot2 = await getBridgeConfig(db, 2);
    expect(slot2.label).toBe("名字二");
    expect(slot2.baseUrl).toBe(url2);
  });

  test("迁移时名字跟随配对：目标拿到源的名字，源名字清掉", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    await updateBridgeConfig(db, 1, {
      baseUrl: "https://home.example",
      token: "tok-move-label",
      label: "家里电脑",
    });
    await updateBridgeConfig(db, 2, { label: "目标旧名字" });
    const res = await Actions.bridgeMovePairing.handler(ctx, {
      fromSlot: 1,
      toSlot: 2,
    });
    expect(res.to.label).toBe("家里电脑");
    expect(res.from.label).toBe("");
    expect((await getBridgeConfig(db, 2)).label).toBe("家里电脑");
    expect((await getBridgeConfig(db, 1)).label).toBe("");
  });
});

describe("连接状态：pairingConnection 判定", () => {
  const NOW = 1_800_000_000_000;
  const paired = { baseUrl: "https://x.example", token: "tok-123456" };

  test("未配对：无地址或无令牌都是 unpaired（与在线时间无关）", () => {
    expect(
      pairingConnection({ baseUrl: "", token: "", lastOnlineAt: null }, NOW),
    ).toBe("unpaired");
    expect(
      pairingConnection(
        { baseUrl: "https://x.example", token: "", lastOnlineAt: NOW },
        NOW,
      ),
    ).toBe("unpaired");
    expect(
      pairingConnection({ baseUrl: "", token: "tok-123456", lastOnlineAt: NOW }, NOW),
    ).toBe("unpaired");
  });

  test("已配对且刚在线 → connected", () => {
    expect(pairingConnection({ ...paired, lastOnlineAt: NOW }, NOW)).toBe(
      "connected",
    );
    expect(
      pairingConnection({ ...paired, lastOnlineAt: NOW - 5_000 }, NOW),
    ).toBe("connected");
  });

  test("已配对但从未在线（lastOnlineAt 为空）→ disconnected", () => {
    expect(pairingConnection({ ...paired, lastOnlineAt: null }, NOW)).toBe(
      "disconnected",
    );
  });

  test("已配对但超过 30 秒未在线 → disconnected", () => {
    expect(
      pairingConnection(
        { ...paired, lastOnlineAt: NOW - CONNECTION_ONLINE_WINDOW_MS - 1 },
        NOW,
      ),
    ).toBe("disconnected");
    expect(
      pairingConnection({ ...paired, lastOnlineAt: NOW - 3_600_000 }, NOW),
    ).toBe("disconnected");
  });

  test("阈值边界：恰好 30 秒整算 connected，30 秒 +1ms 算 disconnected", () => {
    expect(CONNECTION_ONLINE_WINDOW_MS).toBe(30_000);
    expect(
      pairingConnection(
        { ...paired, lastOnlineAt: NOW - CONNECTION_ONLINE_WINDOW_MS },
        NOW,
      ),
    ).toBe("connected");
    expect(
      pairingConnection(
        { ...paired, lastOnlineAt: NOW - CONNECTION_ONLINE_WINDOW_MS - 1 },
        NOW,
      ),
    ).toBe("disconnected");
  });

  test("bridgeStatus 的 pairings 带 connection，两槽位各自独立判定", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    // 槽位 1：已配对且刚刚在线 → connected
    await updateBridgeConfig(db, 1, {
      baseUrl: "https://one.example",
      token: "tok-one-123",
      lastOnlineAt: Date.now(),
    });
    // 槽位 2：已配对但最后在线在一分钟前 → disconnected
    await updateBridgeConfig(db, 2, {
      baseUrl: "https://two.example",
      token: "tok-two-456",
      lastOnlineAt: Date.now() - 60_000,
    });
    const status = await Actions.bridgeStatus.handler(ctx, {});
    expect(status.pairings[0]?.connection).toBe("connected");
    expect(status.pairings[1]?.connection).toBe("disconnected");
    // 清掉槽位 2 的配对 → unpaired
    await updateBridgeConfig(db, 2, { baseUrl: "", token: "" });
    const status2 = await Actions.bridgeStatus.handler(ctx, {});
    expect(status2.pairings[1]?.connection).toBe("unpaired");
  });
});

// ---------------------------------------------------------------------------
// 配对配置备份（空间数据库内记录）
// ---------------------------------------------------------------------------

describe("配对配置备份：建记录快照、列表摘要、逐槽探活恢复、删除、10 条上限", () => {
  test("建备份快照内容正确：含明文令牌与名称，未配对槽位记为空地址", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    await updateBridgeConfig(db, 1, {
      label: "家里电脑",
      baseUrl: "https://one.example",
      token: "tok-plain-1",
    });
    await updateBridgeConfig(db, 2, { label: "公司画布" });
    const res = await Actions.bridgeCreateBackup.handler(ctx, {});
    expect(res.id).toBeTruthy();
    expect(Number.isNaN(Date.parse(res.createdAt))).toBe(false);
    const rows = await db.select().from(schema.bridgeBackups);
    expect(rows.length).toBe(1);
    expect(rows[0]?.id).toBe(res.id);
    expect(new Date(rows[0]?.createdAt ?? 0).toISOString()).toBe(res.createdAt);
    expect(JSON.parse(rows[0]?.payload ?? "{}")).toEqual({
      pairings: [
        {
          slot: 1,
          label: "家里电脑",
          baseUrl: "https://one.example",
          token: "tok-plain-1",
        },
        { slot: 2, label: "公司画布", baseUrl: "", token: "" },
      ],
    });
  });

  test("两个槽位都未配对时拒绝建备份且不落记录", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    await updateBridgeConfig(db, 1, { label: "只有名字" });
    await expect(Actions.bridgeCreateBackup.handler(ctx, {})).rejects.toThrow(
      "两个配对都未配对，无可备份",
    );
    expect((await db.select().from(schema.bridgeBackups)).length).toBe(0);
  });

  test("列表按创建时间倒序，摘要不含令牌与地址", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    await updateBridgeConfig(db, 1, {
      label: "第一版",
      baseUrl: "https://one.example",
      token: "tok-secret-1",
    });
    const first = await Actions.bridgeCreateBackup.handler(ctx, {});
    await updateBridgeConfig(db, 1, { label: "第二版" });
    await updateBridgeConfig(db, 2, {
      label: "公司画布",
      baseUrl: "https://two.example",
      token: "tok-secret-2",
    });
    const second = await Actions.bridgeCreateBackup.handler(ctx, {});
    const res = await Actions.bridgeListBackups.handler(ctx, {});
    expect(res.backups.map((b) => b.id)).toEqual([second.id, first.id]);
    expect(res.backups[0]?.pairings).toEqual([
      { slot: 1, label: "第二版", configured: true },
      { slot: 2, label: "公司画布", configured: true },
    ]);
    expect(res.backups[1]?.pairings).toEqual([
      { slot: 1, label: "第一版", configured: true },
      { slot: 2, label: "", configured: false },
    ]);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("tok-secret-1");
    expect(serialized).not.toContain("tok-secret-2");
    expect(serialized).not.toContain("one.example");
    expect(serialized).not.toContain("two.example");
  });

  test("恢复只动备份里已配对的槽位，未配对槽位跳过不动", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    const server = makeFakeBridgeServer({ token: "right-token" });
    const url = `http://127.0.0.1:${server.port}`;
    try {
      await updateBridgeConfig(db, 1, {
        label: "备份名",
        baseUrl: url,
        token: "right-token",
      });
      const backup = await Actions.bridgeCreateBackup.handler(ctx, {});
      // 备份之后两槽位都被改掉
      await updateBridgeConfig(db, 1, {
        label: "改后名",
        baseUrl: "https://changed.example",
        token: "tok-changed",
      });
      await updateBridgeConfig(db, 2, {
        label: "槽二现行",
        baseUrl: "https://keep.example",
        token: "tok-keep",
      });
      const res = await Actions.bridgeRestoreBackup.handler(ctx, {
        backupId: backup.id,
      });
      expect(res.results[0]).toMatchObject({
        slot: 1,
        saved: true,
        skipped: false,
      });
      expect(res.results[0]?.probe.status).toBe("ok");
      expect(res.results[1]).toMatchObject({
        slot: 2,
        saved: false,
        skipped: true,
      });
      const cfg1 = await getBridgeConfig(db, 1);
      expect(cfg1.baseUrl).toBe(url);
      expect(cfg1.token).toBe("right-token");
      expect(cfg1.label).toBe("备份名");
      // 备份里未配对的槽位 2 原样不动
      const cfg2 = await getBridgeConfig(db, 2);
      expect(cfg2.baseUrl).toBe("https://keep.example");
      expect(cfg2.token).toBe("tok-keep");
      expect(cfg2.label).toBe("槽二现行");
    } finally {
      server.stop(true);
    }
  });

  test("恢复探活：401 拒存不动原配置，不可达保存带警告", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    const server = makeFakeBridgeServer({ token: "right-token" });
    const url = `http://127.0.0.1:${server.port}`;
    const dead = deadLocalUrl();
    try {
      // 槽位 1 备份里是错令牌，槽位 2 地址已死
      await updateBridgeConfig(db, 1, {
        label: "错令牌槽",
        baseUrl: url,
        token: "wrong-token",
      });
      await updateBridgeConfig(db, 2, {
        label: "死地址槽",
        baseUrl: dead,
        token: "tok-dead",
      });
      const backup = await Actions.bridgeCreateBackup.handler(ctx, {});
      await updateBridgeConfig(db, 1, {
        label: "槽一现行",
        baseUrl: "https://keep1.example",
        token: "tok-keep1",
      });
      await updateBridgeConfig(db, 2, {
        label: "槽二现行",
        baseUrl: "https://keep2.example",
        token: "tok-keep2",
      });
      const res = await Actions.bridgeRestoreBackup.handler(ctx, {
        backupId: backup.id,
      });
      expect(res.results[0]).toMatchObject({
        slot: 1,
        saved: false,
        skipped: false,
      });
      expect(res.results[0]?.probe.status).toBe("auth");
      const cfg1 = await getBridgeConfig(db, 1);
      expect(cfg1.baseUrl).toBe("https://keep1.example");
      expect(cfg1.token).toBe("tok-keep1");
      expect(cfg1.label).toBe("槽一现行");
      expect(res.results[1]).toMatchObject({
        slot: 2,
        saved: true,
        skipped: false,
      });
      expect(res.results[1]?.probe.status).toBe("unreachable");
      expect(res.results[1]?.probe.message).toContain("连不上本地");
      const cfg2 = await getBridgeConfig(db, 2);
      expect(cfg2.baseUrl).toBe(dead);
      expect(cfg2.token).toBe("tok-dead");
      expect(cfg2.label).toBe("死地址槽");
    } finally {
      server.stop(true);
    }
  });

  test("删除记录；不存在的备份恢复/删除都报错", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    await updateBridgeConfig(db, 1, {
      baseUrl: "https://one.example",
      token: "tok-1",
    });
    const backup = await Actions.bridgeCreateBackup.handler(ctx, {});
    const deleted = await Actions.bridgeDeleteBackup.handler(ctx, {
      backupId: backup.id,
    });
    expect(deleted.deleted).toBe(true);
    expect((await Actions.bridgeListBackups.handler(ctx, {})).backups).toEqual(
      [],
    );
    await expect(
      Actions.bridgeDeleteBackup.handler(ctx, { backupId: backup.id }),
    ).rejects.toThrow("备份记录不存在");
    await expect(
      Actions.bridgeRestoreBackup.handler(ctx, { backupId: "no-such-id" }),
    ).rejects.toThrow("备份记录不存在");
  });

  test("超过 10 条自动删最旧，只保留最新 10 条", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    await updateBridgeConfig(db, 1, {
      baseUrl: "https://one.example",
      token: "tok-1",
    });
    const ids: string[] = [];
    for (let i = 0; i < 11; i += 1) {
      ids.push((await Actions.bridgeCreateBackup.handler(ctx, {})).id);
    }
    const res = await Actions.bridgeListBackups.handler(ctx, {});
    expect(res.backups.length).toBe(10);
    expect(res.backups.map((b) => b.id)).toEqual(ids.slice(1).reverse());
    expect(res.backups.map((b) => b.id)).not.toContain(ids[0]);
  });
});

// ---------------------------------------------------------------------------
// 可靠性加回 6 项（2026-12-14）：保存探活 / 401 退避 / 在途超时 /
// 健康统计 / 错误历史 / 失败记录 30 天过期。错误历史写侧去重，
// 同文连败不重写行——加回不能把整页闪烁带回来。
// ---------------------------------------------------------------------------

describe("保存探活：bridgeSetConfig 与恢复共用 probePairing", () => {
  test("401 拒存且什么都不存（含名字）；探活成功保存；不可达保存带警告", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    const server = makeFakeBridgeServer({ token: "tok-good-123" });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      await expect(
        Actions.bridgeSetConfig.handler(ctx, {
          baseUrl: url,
          token: "tok-wrong-999",
          label: "不该存的名字",
        }),
      ).rejects.toThrow("桥令牌被本地拒绝");
      const afterReject = await getBridgeConfig(db, 1);
      expect(afterReject.baseUrl).toBe("");
      expect(afterReject.token).toBe("");
      expect(afterReject.label).toBe("");

      const saved = await Actions.bridgeSetConfig.handler(ctx, {
        baseUrl: url,
        token: "tok-good-123",
        label: "家里电脑",
      });
      expect(saved.probe.status).toBe("ok");
      expect(saved.label).toBe("家里电脑");

      const warned = await Actions.bridgeSetConfig.handler(ctx, {
        baseUrl: deadLocalUrl(),
        slot: 2,
        token: "tok-two-456",
      });
      expect(warned.configured).toBe(true);
      expect(warned.probe.status).toBe("unreachable");
      expect(warned.probe.message).toContain("连不上本地");

      const renamed = await Actions.bridgeSetConfig.handler(ctx, {
        baseUrl: "",
        label: "只改名",
        slot: 2,
      });
      expect(renamed.probe.status).toBe("skipped");
    } finally {
      server.stop(true);
    }
  });

  test("保存新令牌清退避；同令牌不可达保存不清", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    await updateBridgeConfig(db, 1, {
      baseUrl: deadLocalUrl(),
      token: "tok-old-111",
      consecutiveAuthFailures: 3,
      authPausedUntil: Date.now() + AUTH_PAUSE_MS,
    });
    // 同令牌换地址、探活不可达：退避保留。
    await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: deadLocalUrl(),
    });
    let config = await getBridgeConfig(db, 1);
    expect(config.consecutiveAuthFailures).toBe(3);
    expect(config.authPausedUntil).not.toBeNull();
    // 新令牌（哪怕现在连不上）：退避清掉，马上能重试。
    await Actions.bridgeSetConfig.handler(ctx, {
      baseUrl: deadLocalUrl(),
      token: "tok-new-222",
    });
    config = await getBridgeConfig(db, 1);
    expect(config.consecutiveAuthFailures).toBe(0);
    expect(config.authPausedUntil).toBeNull();
  });
});

describe("401 退避：连败 3 轮暂停 15 分钟零请求", () => {
  test("暂停后整轮跳过不发请求；到期重置计数；成功清退避", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    const requests: string[] = [];
    const server = makeFakeBridgeServer({ token: "tok-good-123", requests });
    try {
      await updateBridgeConfig(db, 1, {
        baseUrl: `http://127.0.0.1:${server.port}`,
        token: "tok-wrong-999",
      });
      for (let round = 1; round <= AUTH_FAILURE_LIMIT; round += 1) {
        const res = await Actions.bridgeSync.handler(ctx, {});
        expect(res.reason).toBe("auth_failed");
      }
      let config = await getBridgeConfig(db, 1);
      expect(config.consecutiveAuthFailures).toBe(AUTH_FAILURE_LIMIT);
      expect(authPaused(config, Date.now())).toBe(true);
      expect(config.authPausedUntil).toBeGreaterThan(Date.now());
      expect(config.authPausedUntil).toBeLessThanOrEqual(
        Date.now() + AUTH_PAUSE_MS,
      );
      // 暂停中：全量与快同步都零请求。
      const seen = requests.length;
      const paused = await Actions.bridgeSync.handler(ctx, {});
      expect(paused.status).toBe("skipped");
      expect(paused.reason).toBe("auth_paused");
      await Actions.bridgeFastSync.handler(ctx, {});
      expect(requests.length).toBe(seen);
      // 状态面如实报告暂停。
      const status = await Actions.bridgeStatus.handler(ctx, {});
      expect(status.pairings[0]?.authPaused).toBe(true);
      expect(status.pairings[0]?.authPausedUntil).not.toBeNull();
      expect(status.pairings[0]?.consecutiveAuthFailures).toBe(3);
      expect(status.pairings[0]?.recentErrors[0]?.kind).toBe("auth");

      // 暂停到期：计数重置，重新失败只记 1，不立刻再暂停。
      await updateBridgeConfig(db, 1, {
        authPausedUntil: Date.now() - 1_000,
      });
      const retry = await Actions.bridgeSync.handler(ctx, {});
      expect(retry.reason).toBe("auth_failed");
      expect(requests.length).toBeGreaterThan(seen);
      config = await getBridgeConfig(db, 1);
      expect(config.consecutiveAuthFailures).toBe(1);
      expect(config.authPausedUntil).toBeNull();

      // 令牌改对后一轮成功：退避清零。
      await updateBridgeConfig(db, 1, { token: "tok-good-123" });
      const ok = await Actions.bridgeSync.handler(ctx, {});
      expect(ok.status).toBe("ok");
      config = await getBridgeConfig(db, 1);
      expect(config.consecutiveAuthFailures).toBe(0);
      expect(config.authPausedUntil).toBeNull();
      expect(config.lastError).toBeNull();
    } finally {
      server.stop(true);
    }
  });

  test("recordAuthFailure / clearAuthBackoff 单元语义", async () => {
    const { db } = makeDb();
    const t0 = 1_700_000_000_000;
    expect(await recordAuthFailure(db, 1, t0)).toBeNull();
    expect(await recordAuthFailure(db, 1, t0)).toBeNull();
    expect(await recordAuthFailure(db, 1, t0)).toBe(t0 + AUTH_PAUSE_MS);
    expect(await clearAuthBackoff(db, 1)).toBe(true);
    expect(await clearAuthBackoff(db, 1)).toBe(false);
    const config = await getBridgeConfig(db, 1);
    expect(config.consecutiveAuthFailures).toBe(0);
    expect(config.authPausedUntil).toBeNull();
  });
});

describe("在途超时：在途超过 30 分钟自动结算", () => {
  test("stale working 结算 failed 并回送 cleaned；fresh working 与 done 不动", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    const failPosts: string[] = [];
    const server = makeFakeBridgeServer({ failPosts });
    try {
      await updateBridgeConfig(db, 1, {
        baseUrl: `http://127.0.0.1:${server.port}`,
        token: "tok-123456",
      });
      await insertJob(db, "stale-working", "task-video", { parsed: {} });
      await insertJob(db, "fresh-working", "task-video", { parsed: {} });
      await insertJob(db, "old-done", "text", { prompt: "x" });
      await transitionBridgeJob(db, "stale-working", ["queued"], "working");
      await transitionBridgeJob(db, "fresh-working", ["queued"], "working");
      await transitionBridgeJob(db, "old-done", ["queued"], "done", {
        resultType: "text",
        resultText: "正文",
      });
      const old = Date.now() - STALE_WORKING_MS - 60_000;
      await db
        .update(schema.bridgeJobs)
        .set({ updatedAt: old })
        .where(eq(schema.bridgeJobs.jobId, "stale-working"));
      await db
        .update(schema.bridgeJobs)
        .set({ updatedAt: old })
        .where(eq(schema.bridgeJobs.jobId, "old-done"));

      const res = await Actions.bridgeFastSync.handler(ctx, {});
      expect(res.status).toBe("ok");
      const stale = await getBridgeJob(db, "stale-working");
      expect(stale?.status).toBe("cleaned");
      expect(stale?.error).toBe(STALE_WORKING_ERROR);
      expect(failPosts).toEqual(["stale-working"]);
      expect((await getBridgeJob(db, "fresh-working"))?.status).toBe(
        "working",
      );
      // done 再旧也不超时：结果正常回送走到 cleaned、无错误。
      const done = await getBridgeJob(db, "old-done");
      expect(done?.status).toBe("cleaned");
      expect(done?.error).toBeNull();
    } finally {
      server.stop(true);
    }
  });

  test("settleStaleWorking 只结算本槽位", async () => {
    const { db } = makeDb();
    await insertJob(db, "s1-stale", "task-image", {}, 1);
    await insertJob(db, "s2-stale", "task-image", {}, 2);
    await transitionBridgeJob(db, "s1-stale", ["queued"], "working");
    await transitionBridgeJob(db, "s2-stale", ["queued"], "working");
    await db
      .update(schema.bridgeJobs)
      .set({ updatedAt: Date.now() - STALE_WORKING_MS - 1_000 })
      .where(eq(schema.bridgeJobs.status, "working"));
    expect(await settleStaleWorking(db, 1)).toBe(1);
    expect((await getBridgeJob(db, "s1-stale"))?.status).toBe("failed");
    expect((await getBridgeJob(db, "s2-stale"))?.status).toBe("working");
  });
});

describe("健康统计与错误历史", () => {
  test("健康从台账聚合：上次成功、24 小时成功/失败按槽位分开", async () => {
    const { db } = makeDb();
    const { ctx } = makeFakeCtx(db);
    const now = Date.now();
    const mk = async (
      jobId: string,
      slot: PairingSlot,
      status: "cleaned" | "failed" | "done",
      error: string | null,
      createdAgo: number,
      updatedAgo: number,
    ) => {
      await insertJob(db, jobId, "text", { prompt: "x" }, slot);
      await db
        .update(schema.bridgeJobs)
        .set({
          status,
          error,
          createdAt: now - createdAgo,
          updatedAt: now - updatedAgo,
        })
        .where(eq(schema.bridgeJobs.jobId, jobId));
    };
    await mk("ok-recent", 1, "cleaned", null, 60_000, 30_000);
    await mk("ok-old", 1, "cleaned", null, 3 * 24 * 3600_000, 3 * 24 * 3600_000);
    await mk("fail-recent", 1, "cleaned", "生成失败", 120_000, 60_000);
    await mk("fail-pending", 1, "failed", "还没回送", 180_000, 90_000);
    await mk("slot2-ok", 2, "done", null, 60_000, 10_000);

    const health1 = await getPairingHealth(db, 1, now);
    expect(health1.lastSuccessfulJobAt).toBe(now - 30_000);
    expect(health1.success24h).toBe(1);
    expect(health1.failed24h).toBe(2);
    const health2 = await getPairingHealth(db, 2, now);
    expect(health2.success24h).toBe(1);
    expect(health2.failed24h).toBe(0);

    const status = await Actions.bridgeStatus.handler(ctx, {});
    expect(status.pairings[0]?.success24h).toBe(1);
    expect(status.pairings[0]?.failed24h).toBe(2);
    expect(status.pairings[0]?.lastSuccessfulJobAt).not.toBeNull();
    expect(status.pairings[1]?.success24h).toBe(1);
  });

  test("错误历史只记状态变化：同文连败一条、恢复后重现再记、封顶 5 条", async () => {
    const { db } = makeDb();
    const t0 = 1_700_000_000_000;
    await recordSlotError(db, 1, "unreachable", "隧道 530", t0);
    for (let round = 1; round <= 20; round += 1) {
      await recordSlotError(
        db,
        1,
        "unreachable",
        "隧道 530",
        t0 + round * 5_000,
      );
    }
    let config = await getBridgeConfig(db, 1);
    expect(parseRecentErrors(config.recentErrors)).toEqual([
      { kind: "unreachable", error: "隧道 530", at: t0 },
    ]);
    // 恢复清除当前错误，历史保留；同文重现是新一条。
    await clearSlotError(db, 1);
    await recordSlotError(db, 1, "unreachable", "隧道 530", t0 + 600_000);
    config = await getBridgeConfig(db, 1);
    expect(parseRecentErrors(config.recentErrors).length).toBe(2);
    // 不同错误依次入列，封顶 5 条、最新在前。
    for (let i = 1; i <= 6; i += 1) {
      await recordSlotError(db, 1, "other", `错误${i}`, t0 + i * 1000);
    }
    const history = parseRecentErrors(
      (await getBridgeConfig(db, 1)).recentErrors,
    );
    expect(history.length).toBe(5);
    expect(history[0]?.error).toBe("错误6");
    expect(history[4]?.error).toBe("错误2");
    // 坏 JSON 当空历史。
    expect(parseRecentErrors("不是JSON")).toEqual([]);
    expect(parseRecentErrors(null)).toEqual([]);
  });

  test("存量错误状态（历史列之前）同文重复时回填一条历史，之后仍去重", async () => {
    const { db } = makeDb();
    const t0 = 1_700_000_000_000;
    await updateBridgeConfig(db, 1, {
      lastError: "本地桥 /bridge/pending 返回 530",
      lastErrorAt: t0,
    });
    expect(
      await recordSlotError(
        db,
        1,
        "unreachable",
        "本地桥 /bridge/pending 返回 530",
        t0 + 5_000,
      ),
    ).toBe(true);
    let config = await getBridgeConfig(db, 1);
    expect(config.lastErrorAt).toBe(t0);
    expect(parseRecentErrors(config.recentErrors)).toEqual([
      {
        kind: "unreachable",
        error: "本地桥 /bridge/pending 返回 530",
        at: t0,
      },
    ]);
    const updatedAt = config.updatedAt;
    expect(
      await recordSlotError(
        db,
        1,
        "unreachable",
        "本地桥 /bridge/pending 返回 530",
        t0 + 10_000,
      ),
    ).toBe(false);
    config = await getBridgeConfig(db, 1);
    expect(config.updatedAt).toBe(updatedAt);
  });
});

describe("失败记录 30 天过期", () => {
  test("全量轮删超期失败记录；快同步不删；成功与近期失败保留", async () => {
    const { db } = makeDb();
    const { ctx, calls } = makeFakeCtx(db);
    const now = Date.now();
    const mk = async (
      jobId: string,
      status: "cleaned" | "failed",
      error: string | null,
      updatedAgo: number,
    ) => {
      await insertJob(db, jobId, "text", { prompt: "x" });
      await db
        .update(schema.bridgeJobs)
        .set({ status, error, updatedAt: now - updatedAgo })
        .where(eq(schema.bridgeJobs.jobId, jobId));
    };
    const DAY = 24 * 3600_000;
    await mk("expired-cleaned-fail", "cleaned", "旧失败", 31 * DAY);
    await mk("expired-failed", "failed", "旧失败未回送", 40 * DAY);
    await mk("recent-fail", "cleaned", "新失败", 2 * DAY);
    await mk("old-success", "cleaned", null, 60 * DAY);

    const fast = await Actions.bridgeFastSync.handler(ctx, {});
    expect(fast.expired).toBe(0);
    expect(await getBridgeJob(db, "expired-cleaned-fail")).not.toBeNull();

    const full = await Actions.bridgeSync.handler(ctx, {});
    expect(full.expired).toBe(2);
    expect(await getBridgeJob(db, "expired-cleaned-fail")).toBeNull();
    expect(await getBridgeJob(db, "expired-failed")).toBeNull();
    expect(await getBridgeJob(db, "recent-fail")).not.toBeNull();
    expect(await getBridgeJob(db, "old-success")).not.toBeNull();
    // 作业目录连带清理（fake ctx 记录 deleteJobDir 调用）。
    expect(
      calls.priv.filter((c) => c.name === "deleteJobDir").length,
    ).toBe(2);
  });
});

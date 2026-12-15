// actions.ts — YoYo桥的全部动作：
//   bridgeSync / bridgeFastSync — 同步编排：对两个配对槽位各跑
//     一轮（全量轮拉新 + 对账本槽位本地已取消的 queued 孤儿行 +
//     两轮都跑本槽位在途跟进）；槽位未配置则跳过该槽位，两槽位
//     都未配置时整轮空转回 skipped，不发请求不抛错。一槽位不可达
//     只记到该槽位自己的 config 行，绝不中断另一槽位。两个同步
//     定时任务都是 5 秒一轮，只有本轮真的改变了页面要显示的
//     状态（任务计数/最近任务、连接状态、错误文本等，见
//     displaySnapshot）才 invalidateQueries 通知页面重拉；空手
//     的轮次（尤其无在途任务的快同步）不通知，否则服务端失效
//     会绕过页面自己的放慢轮询、每 5 秒强制整页重拉重渲染。
//     快同步整轮无变化回 skipped/no_change。槽位错误状态的写入
//     收口在 bridge-store（recordSlotError/clearSlotError/
//     recordSlotOnline）：同一条错误连着失败多少轮都只记首次
//     出现的时刻，成功轮次在整轮无错误时才在轮末清除错误状态，
//     断线稳态下数据库里的错误时间不抖，页面无需显示层掩盖。
//   bridgeSetConfig / bridgeStatus — 配对设置面（按 slot 作用，
//     令牌只以掩码出现）。保存与恢复共用同一探活（probePairing）：
//     401 拒存、不可达保存带警告、只改名/清除不探活。401 连败
//     3 轮的槽位暂停 15 分钟零请求（bridge-store 的 auth backoff）；
//     在途 working 超 30 分钟自动结算（bridge-deliver 看门狗）；
//     失败记录保留 30 天、全量轮到期自动清除；每槽位健康统计
//     从任务台账聚合，错误历史只记状态变化（写侧去重，同文连败
//     不重写行）。
//   bridgeMovePairing — 运维动作：把一个槽位的配对整体迁移到另一
//     个槽位（服务端内部原样复制，令牌只回掩码），可同时清开源槽位。
//   bridgeClearFailed — 清除失败记录（failed 行 + 已清理但带失败
//     原因的行），连带删作业目录；成功与在途记录不动。
//   bridgeCreateBackup / bridgeListBackups / bridgeRestoreBackup /
//     bridgeDeleteBackup — 配对配置备份记录：快照存在本空间数据库
//     的 bridge_backups 表里（只留最新 10 条，payload 含明文令牌、
//     与 bridge_config 同一暴露面、不外传，不再有导出文件/导入
//     文件那套）；恢复逐槽探活（401 拒存、不可达保存带警告），
//     备份里未配对的槽位跳过不动。
//   completeBridgeJob / failBridgeJob — 后台生成任务的交付回调。
// 桥任务是自包含记录：没有画布的项目/节点/图结构。

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { Contracts } from "@space/privileged";
import * as schema from "./schema";
import {
PAIRING_SLOTS,
acquireSyncLease,
authPaused,
clearAuthBackoff,
countBridgeJobsByStatus,
clearSlotError,
countClearableFailedJobs,
deleteBridgeBackup,
deleteBridgeJobsByIds,
effectivePairingId,
getBridgeBackup,
getBridgeConfig,
getBridgeJob,
getPairingHealth,
insertBridgeBackup,
insertBridgeJob,
listBridgeBackups,
listClearableFailedJobs,
listRecentBridgeJobs,
maskBridgeToken,
pairingConnection,
pairingIdForSlot,
parseRecentErrors,
recordAuthFailure,
recordSlotError,
recordSlotOnline,
parseBackupPayload,
releaseSyncLease,
slotOfPairingId,
transitionBridgeJob,
updateBridgeConfig,
type Db,
type PairingSlot,
} from "./bridge-store";
import {
BridgeAuthError,
bridgeErrorKind,
createBridgeTransport,
normalizeBridgeBaseUrl,
type BridgePendingJob,
type BridgeTransport,
} from "./bridge-transport";
import {
PermanentJobError,
SYNC_KINDS,
TASK_KINDS,
errMsg,
executeSyncJob,
jobDirName,
prepareTaskJob,
spawnPreparedTask,
validateSyncPayload,
} from "./bridge-executor";
import {
followUpInFlight,
reconcileOrphanedQueued,
zeroCounts,
type SyncCounts,
} from "./bridge-deliver";

const MAX_CLAIMS_PER_ROUND = 3;

const syncResponse = z.object({
  status: z.enum(["ok", "skipped"]),
  reason: z.string().nullable(),
  claimed: z.number(),
  dispatched: z.number(),
  delivered: z.number(),
  cleaned: z.number(),
  failed: z.number(),
  expired: z.number(),
});

type SyncResult = z.infer<typeof syncResponse>;

const ALL_PRIVILEGED = [
  Contracts.ensureJobDir,
  Contracts.writeJobFile,
  Contracts.readJobFile,
  Contracts.probeJobFile,
  Contracts.deleteJobFile,
  Contracts.deleteJobDir,
  Contracts.mirrorBlobToJobFile,
  Contracts.convertImageToPng,
  Contracts.shrinkImageForInference,
];

// ---------------------------------------------------------------------------
// Claim phase (full rounds only), scoped to one slot
// ---------------------------------------------------------------------------

async function claimAndDispatch(
  ctx: Ctx,
  db: Db,
  slot: PairingSlot,
  transport: BridgeTransport,
  pending: BridgePendingJob[],
  counts: SyncCounts,
): Promise<{ errorRecorded: boolean; authFailed: boolean }> {
  let handled = 0;
  let errorRecorded = false;
  let authFailed = false;
  for (const job of pending) {
    if (handled >= MAX_CLAIMS_PER_ROUND) break;
    const existing = await getBridgeJob(db, job.jobId);
    if (existing && existing.status !== "queued") continue;
    // A jobId already claimed by the other slot is never re-claimed
    // here: jobIds are unique to one local side, and re-stamping
    // would corrupt the other slot's bookkeeping.
    if (existing && effectivePairingId(existing) !== pairingIdForSlot(slot)) {
      continue;
    }
    handled += 1;
    if (!existing) {
      const inserted = await insertBridgeJob(db, {
        jobId: job.jobId,
        kind: job.kind,
        localProjectId: job.projectId,
        localNodeId: job.nodeId,
        pairingId: pairingIdForSlot(slot),
        payload: JSON.stringify(job.payload ?? {}),
      });
      if (inserted) counts.claimed += 1;
    }
    const row = await getBridgeJob(db, job.jobId);
    if (!row || row.status !== "queued") continue;

    // Prepare: validate the payload, and for task-* jobs download
    // the reference files into the job directory first.
    let preparedMessage: string | null = null;
    if (TASK_KINDS.has(row.kind)) {
      try {
        preparedMessage = (await prepareTaskJob(ctx, db, transport, row)).message;
      } catch (err) {
        if (err instanceof PermanentJobError) {
          await transitionBridgeJob(db, row.jobId, ["queued"], "failed", {
            error: err.message,
          });
        } else {
          // Retryable: the row stays queued, this slot's config
          // records why (same text repeating keeps its first-seen
          // time — see recordSlotError).
          errorRecorded = true;
          if (err instanceof BridgeAuthError) authFailed = true;
          await recordSlotError(db, slot, bridgeErrorKind(err), errMsg(err));
        }
        continue;
      }
    } else if (SYNC_KINDS.has(row.kind)) {
      const invalid = validateSyncPayload(row);
      if (invalid) {
        await transitionBridgeJob(db, row.jobId, ["queued"], "failed", {
          error: invalid,
        });
        continue;
      }
    } else {
      await transitionBridgeJob(db, row.jobId, ["queued"], "failed", {
        error: `未知任务类型：${row.kind || "(空)"}`,
      });
      continue;
    }

    try {
      await transport.ackClaim(job.jobId);
    } catch (err) {
      // Not claimed on the local side: no dispatch, row stays queued.
      errorRecorded = true;
      if (err instanceof BridgeAuthError) authFailed = true;
      await recordSlotError(db, slot, bridgeErrorKind(err), errMsg(err));
      continue;
    }

    counts.dispatched += 1;
    if (preparedMessage != null) {
      await spawnPreparedTask(ctx, db, row, preparedMessage);
    } else {
      await executeSyncJob(ctx, db, transport, row);
    }
  }
  return { errorRecorded, authFailed };
}

// ---------------------------------------------------------------------------
// Sync rounds: one round per configured slot, slots fully isolated
// ---------------------------------------------------------------------------

type SlotRoundOutcome =
  | "not_configured"
  | "lease_held"
  | "unreachable"
  | "auth_failed"
  | "auth_paused"
  | "ok";

/** Runs one slot's sync round under that slot's own lease, with a
 * transport built from that slot's own baseUrl/token. Every error
 * and online timestamp lands on that slot's config row only. */
async function runSlotRound(
  ctx: Ctx,
  db: Db,
  slot: PairingSlot,
  mode: "full" | "fast",
  counts: SyncCounts,
): Promise<SlotRoundOutcome> {
  const config = await getBridgeConfig(db, slot);
  if (!config.baseUrl || !config.token) return "not_configured";
  // Auth backoff: inside the pause the slot sends zero requests.
  // An expired pause resets the counter first — it must fail the
  // limit again in fresh rounds to re-pause.
  if (authPaused(config, Date.now())) return "auth_paused";
  if (config.authPausedUntil != null) await clearAuthBackoff(db, slot);
  const owner = crypto.randomUUID();
  if (!(await acquireSyncLease(db, slot, owner))) return "lease_held";
  try {
    const transport = createBridgeTransport({
      baseUrl: config.baseUrl,
      token: config.token,
    });
    let errorRecorded = false;
    let authFailed = false;
    if (mode === "full") {
      let pending: BridgePendingJob[];
      try {
        pending = await transport.getPending();
      } catch (err) {
        await recordSlotError(db, slot, bridgeErrorKind(err), errMsg(err));
        if (err instanceof BridgeAuthError) {
          await recordAuthFailure(db, slot);
          return "auth_failed";
        }
        return "unreachable";
      }
      // Heartbeat only: the error state is cleared at the end of
      // the round, and only if the whole round recorded no error.
      // Clearing here would make a claim/delivery error that
      // repeats every round be re-recorded with a fresh time each
      // round — the exact churn recordSlotError exists to stop.
      await recordSlotOnline(db, slot);
      await clearAuthBackoff(db, slot);
      const claim = await claimAndDispatch(
        ctx,
        db,
        slot,
        transport,
        pending,
        counts,
      );
      errorRecorded = claim.errorRecorded;
      authFailed = claim.authFailed;
      // Reconcile against this slot's fresh pending list only:
      // queued rows of THIS slot that its local side no longer
      // offers were stopped/cancelled locally before dispatch —
      // settle them instead of leaving them frozen in 待处理
      // forever. The other slot's rows are never touched here.
      await reconcileOrphanedQueued(
        db,
        slot,
        new Set(pending.map((job) => job.jobId)),
      );
    }
    const follow = await followUpInFlight(ctx, db, slot, transport, counts);
    errorRecorded = errorRecorded || follow.errorRecorded;
    authFailed = authFailed || follow.authFailed;
    // One auth-failure count per round, however many requests in
    // it were rejected (getPending rejection already counted and
    // returned above; a successful getPending cleared the counter
    // before claim/follow-up could fail).
    if (authFailed) await recordAuthFailure(db, slot);
    // A full round that reached the local side and recorded no
    // slot error means the error state has recovered: clear it.
    // Fast rounds never probe the tunnel, so they never clear.
    if (mode === "full" && !errorRecorded) {
      await clearSlotError(db, slot);
    }
    if (follow.aborted) return "unreachable";
    if (authFailed) return "auth_failed";
    return "ok";
  } finally {
    await releaseSyncLease(db, slot, owner);
  }
}

/** 页面显示状态的快照：bridgeStatus 里真正渲染给人看的字段
 * （配对名/连接状态/隧道地址/掩码令牌/错误文本与首次出现
 * 时刻、任务计数、最近任务），序列化后供一轮同步前后比对。
 * 错误时刻进快照：它在写侧已去抖（同一条错误不重写时刻，
 * 见 recordSlotError），稳态下不抖，进快照不会把空转轮次
 * 误报为变化。不进快照的只有两个按设计每轮都变的字段：
 * lastOnlineAt 是连接心跳（每轮成功都前进，连接翻转已由
 * connection 表达，分钟级显示随页面轮询更新），leaseHeld
 * 是同步锁的持有状态（每轮占锁/释放翻动，算进变化等于每轮
 * 都「有变化」，失效通知就又变成 5 秒一次的整页重拉；租约
 * 显示随页面自己的轮询更新即可）。 */
async function displaySnapshot(db: Db): Promise<string> {
  const now = Date.now();
  const pairings = await Promise.all(
    PAIRING_SLOTS.map(async (slot) => {
      const config = await getBridgeConfig(db, slot);
      return {
        slot,
        label: config.label,
        configured: Boolean(config.baseUrl && config.token),
        connection: pairingConnection(config, now),
        baseUrl: config.baseUrl,
        tokenMasked: maskBridgeToken(config.token),
        lastError: config.lastError,
        lastErrorAt: config.lastErrorAt,
        // Pause deadline and error history are displayed and only
        // change on real state changes (history is write-deduped),
        // so they belong in the snapshot. The raw failure counter
        // is not displayed and stays out.
        authPausedUntil: authPaused(config, now)
          ? config.authPausedUntil
          : null,
        recentErrors: parseRecentErrors(config.recentErrors),
        health: await getPairingHealth(db, slot, now),
      };
    }),
  );
  const [queued, working, done, failed, cleaned, clearableFailed, recent] =
    await Promise.all([
      countBridgeJobsByStatus(db, "queued"),
      countBridgeJobsByStatus(db, "working"),
      countBridgeJobsByStatus(db, "done"),
      countBridgeJobsByStatus(db, "failed"),
      countBridgeJobsByStatus(db, "cleaned"),
      countClearableFailedJobs(db),
      listRecentBridgeJobs(db, 10),
    ]);
  return JSON.stringify({
    pairings,
    pending: queued,
    inFlight: working + done,
    failed,
    cleaned,
    clearableFailed,
    recentJobs: recent.map((row) => ({
      jobId: row.jobId,
      kind: row.kind,
      status: row.status,
      error: row.error,
      genSize: row.genSize,
      pairing: slotOfPairingId(row.pairingId),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),
  });
}

/** Failed records are kept this long, then full rounds delete
 * them automatically (manual clear stays available any time). */
export const FAILED_RETENTION_MS = 30 * 24 * 60 * 60_000;

/** Deletes the given failed-record rows and their job directories
 * (best-effort). Shared by manual clear and the retention sweep —
 * one definition of how a failed record goes away. */
async function deleteFailedRows(
  ctx: Ctx,
  db: Db,
  rows: { jobId: string; jobDir: string | null }[],
): Promise<number> {
  for (const row of rows) {
    const dirName = row.jobDir ?? jobDirName(row.jobId);
    try {
      await ctx.executePrivileged(Contracts.deleteJobDir, { dirName });
    } catch {
      // Best-effort: a missing directory must not block deletion.
    }
  }
  return deleteBridgeJobsByIds(
    db,
    rows.map((r) => r.jobId),
  );
}

/** Retention sweep (full rounds only): clearable failed records
 * untouched for over 30 days are deleted with their job dirs.
 * Successful and in-flight rows are never touched — the clearable
 * definition is the manual-clear one. */
async function expireFailedRecords(
  ctx: Ctx,
  db: Db,
  counts: SyncCounts,
  now: number = Date.now(),
): Promise<void> {
  const rows = (await listClearableFailedJobs(db)).filter(
    (row) => now - row.updatedAt > FAILED_RETENTION_MS,
  );
  if (rows.length === 0) return;
  counts.expired += await deleteFailedRows(ctx, db, rows);
}

/** Runs every configured slot's round and folds the outcomes into
 * the single sync result the schedulers have always consumed. Both
 * slots unconfigured keeps the original skipped/not_configured
 * semantics; one healthy slot makes the round ok even when the
 * other slot is unreachable or its lease is held elsewhere.
 *
 * The page is only notified (invalidateQueries) when this round
 * actually changed what the page displays — job counts/recent
 * jobs, a pairing's connection state, its error text (see
 * displaySnapshot) — or moved any sync counter. Both sync timers
 * fire every 5 seconds; notifying on an empty round (above all a
 * fast round with nothing in flight, which never even probes the
 * tunnel) forces every open page to refetch and re-render every
 * 5 seconds, bypassing the page's own slowed polling entirely.
 * A fast round that changed nothing reports skipped/no_change;
 * the page's own polling remains the backstop for minute-level
 * timestamp display. */
async function runSyncRound(ctx: Ctx, mode: "full" | "fast"): Promise<SyncResult> {
  const db = ctx.db<typeof schema>();
  const counts = zeroCounts();
  const before = await displaySnapshot(db);
  const outcomes: SlotRoundOutcome[] = [];
  for (const slot of PAIRING_SLOTS) {
    outcomes.push(await runSlotRound(ctx, db, slot, mode, counts));
  }
  if (mode === "full") await expireFailedRecords(ctx, db, counts);
  const after = await displaySnapshot(db);
  const changed =
    before !== after ||
    counts.claimed > 0 ||
    counts.dispatched > 0 ||
    counts.delivered > 0 ||
    counts.cleaned > 0 ||
    counts.failed > 0 ||
    counts.expired > 0;
  if (changed) ctx.invalidateQueries();
  if (outcomes.every((o) => o === "not_configured")) {
    return { status: "skipped", reason: "not_configured", ...counts };
  }
  if (outcomes.includes("ok")) {
    if (mode === "fast" && !changed) {
      return { status: "skipped", reason: "no_change", ...counts };
    }
    return { status: "ok", reason: null, ...counts };
  }
  if (outcomes.includes("auth_failed")) {
    return { status: "skipped", reason: "auth_failed", ...counts };
  }
  if (outcomes.includes("auth_paused")) {
    return { status: "skipped", reason: "auth_paused", ...counts };
  }
  if (outcomes.includes("unreachable")) {
    return { status: "skipped", reason: "local_unreachable", ...counts };
  }
  return { status: "skipped", reason: "lease_held", ...counts };
}

// ---------------------------------------------------------------------------
// Delivery callbacks (completeBridgeJob / failBridgeJob)
// ---------------------------------------------------------------------------

const settleResponse = z.object({
  status: z.string(),
  error: z.string().nullable(),
});

type SettleResult = z.infer<typeof settleResponse>;

const MEDIA_PREFIX_BY_KIND: Record<string, string> = {
  "task-image": "image/",
  "task-video": "video/",
  "task-audio": "audio/",
};

async function settleComplete(
  ctx: Ctx,
  args: { jobId: string; filePath: string; title?: string },
): Promise<SettleResult> {
  const db = ctx.db<typeof schema>();
  const row = await getBridgeJob(db, args.jobId);
  if (!row) return { status: "failed", error: "任务不存在" };
  if (row.status !== "queued" && row.status !== "working") {
    // Already settled (done / failed / delivered / cleaned): a
    // repeated callback is idempotent and changes nothing.
    return { status: row.status, error: row.error };
  }
  const dirName = row.jobDir ?? jobDirName(row.jobId);
  const dir = await ctx.executePrivileged(Contracts.ensureJobDir, { dirName });
  const normalized = args.filePath.replace(/\\/g, "/");
  const dirNormalized = dir.path.replace(/\\/g, "/");
  if (!normalized.startsWith(`${dirNormalized}/`)) {
    const error = "成片不在本任务作业目录内，已拒绝回传";
    await transitionBridgeJob(db, row.jobId, ["queued", "working"], "failed", {
      error,
    });
    return { status: "failed", error };
  }
  let file: { dataBase64: string; sizeBytes: number; contentType: string };
  try {
    file = await ctx.executePrivileged(Contracts.readJobFile, {
      path: args.filePath,
    });
  } catch (err) {
    const error = `成片文件读取失败：${errMsg(err)}`;
    await transitionBridgeJob(db, row.jobId, ["queued", "working"], "failed", {
      error,
    });
    return { status: "failed", error };
  }
  const prefix = MEDIA_PREFIX_BY_KIND[row.kind];
  if (prefix && !file.contentType.startsWith(prefix)) {
    const error = `成片类型与任务不符：期望 ${prefix}*，实际 ${file.contentType}`;
    await transitionBridgeJob(db, row.jobId, ["queued", "working"], "failed", {
      error,
    });
    return { status: "failed", error };
  }
  const probe = await ctx.executePrivileged(Contracts.probeJobFile, {
    path: args.filePath,
  });
  const fileName =
    normalized.split("/").filter(Boolean).pop() ?? "result";
  const moved = await transitionBridgeJob(
    db,
    row.jobId,
    ["queued", "working"],
    "done",
    {
      jobDir: dirName,
      resultType: "media",
      resultFilePath: args.filePath,
      resultFileName: fileName,
      resultContentType: file.contentType,
      resultTitle: args.title ?? row.resultTitle,
      genSize:
        probe.width != null && probe.height != null
          ? `${probe.width}x${probe.height}`
          : null,
      error: null,
    },
  );
  if (!moved) {
    const fresh = await getBridgeJob(db, row.jobId);
    return { status: fresh?.status ?? "failed", error: fresh?.error ?? null };
  }
  ctx.invalidateQueries();
  return { status: "done", error: null };
}

async function settleFail(
  ctx: Ctx,
  args: { jobId: string; error: string },
): Promise<SettleResult> {
  const db = ctx.db<typeof schema>();
  const row = await getBridgeJob(db, args.jobId);
  if (!row) return { status: "failed", error: "任务不存在" };
  if (row.status === "queued" || row.status === "working") {
    await transitionBridgeJob(db, row.jobId, ["queued", "working"], "failed", {
      error: args.error,
    });
    ctx.invalidateQueries();
    return { status: "failed", error: args.error };
  }
  // Already settled: repeated failure callbacks are ignored.
  return { status: row.status, error: row.error };
}

const clearFailedResponse = z.object({
  deleted: z.number(),
});

type ClearFailedResult = z.infer<typeof clearFailedResponse>;

/** Deletes every clearable failed record: rows still in `failed`,
 * plus cleaned/delivered rows that still carry a failure error.
 * Job directories are torn down best-effort before the rows go.
 * In-flight (queued/working/done) and successful records are kept. */
async function clearFailedRecords(ctx: Ctx): Promise<ClearFailedResult> {
  const db = ctx.db<typeof schema>();
  const rows = await listClearableFailedJobs(db);
  if (rows.length === 0) return { deleted: 0 };
  const deleted = await deleteFailedRows(ctx, db, rows);
  if (deleted > 0) ctx.invalidateQueries();
  return { deleted };
}

// ---------------------------------------------------------------------------
// Pairing probe (shared by save and backup-restore)
// ---------------------------------------------------------------------------

/** Save/restore probes get a short leash so the settings page never
 * hangs on a dead tunnel; sync rounds keep their 60s timeout. */
const PROBE_TIMEOUT_MS = 10_000;

const probeResponse = z.object({
  status: z.enum(["ok", "unreachable", "auth", "skipped"]),
  message: z.string().optional(),
});

type ProbeOutcome = z.infer<typeof probeResponse>;

/** One getPending against a candidate pairing. 401 → "auth" (the
 * token is wrong; callers refuse to save). Anything else that keeps
 * the probe from succeeding — network failure, timeout, 530, local
 * side not paired yet (503) — → "unreachable": the pairing may well
 * be right and the local side simply down, so callers save and warn
 * instead of refusing. */
async function probePairing(
  baseUrl: string,
  token: string,
): Promise<ProbeOutcome> {
  const transport = createBridgeTransport({
    baseUrl,
    token,
    fetchImpl: (input, init) =>
      fetch(input, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }),
  });
  try {
    await transport.getPending();
    return { status: "ok" };
  } catch (err) {
    if (err instanceof BridgeAuthError) {
      return { status: "auth", message: "桥令牌被本地拒绝，请核对令牌" };
    }
    return {
      status: "unreachable",
      message: `已保存，但现在连不上本地（${errMsg(err)}），稍后再看`,
    };
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const slotArg = z
  .number()
  .int()
  .min(1)
  .max(2)
  .optional()
  .describe("Pairing slot: 1 or 2 (defaults to 1)");

function toSlot(value: number | undefined): PairingSlot {
  return value === 2 ? 2 : 1;
}

const pairingStatus = z.object({
  slot: z.number(),
  label: z.string(),
  configured: z.boolean(),
  connection: z.enum(["unpaired", "connected", "disconnected"]),
  baseUrl: z.string(),
  tokenMasked: z.string(),
  lastOnlineAt: z.string().nullable(),
  lastError: z.string().nullable(),
  lastErrorAt: z.string().nullable(),
  leaseHeld: z.boolean(),
  authPaused: z.boolean(),
  authPausedUntil: z.string().nullable(),
  consecutiveAuthFailures: z.number(),
  recentErrors: z.array(
    z.object({
      kind: z.enum(["auth", "unreachable", "other"]),
      error: z.string(),
      at: z.string(),
    }),
  ),
  lastSuccessfulJobAt: z.string().nullable(),
  success24h: z.number(),
  failed24h: z.number(),
});

const pairingSummary = z.object({
  slot: z.number(),
  label: z.string(),
  configured: z.boolean(),
  baseUrl: z.string(),
  tokenMasked: z.string(),
});

export const Actions = {
  bridgeSync: defineAction({
    description:
      "Full bridge sync round: for each configured pairing slot (1 and 2), pulls queued generation jobs from that slot's paired local canvas through its tunnel, executes them in this space (direct generation, inference, or spawned tasks), delivers results back through the same slot, and reconciles that slot's queued jobs its local side no longer offers (stopped/cancelled locally before dispatch) by settling them as failed so they never freeze in pending. Unconfigured slots are skipped; a slot that is unreachable only records its own error and never blocks the other slot. Skips harmlessly when no slot is configured. Slots whose token was rejected 3 rounds in a row pause 15 minutes with zero requests (skipped/auth_paused); working jobs untouched over 30 minutes settle as failed; clearable failed records untouched over 30 days expire (expired count). Open pages are only notified to refetch when the round actually changed displayed state (jobs, connection, error text), never on an idle round.",
    request: z.object({}),
    response: syncResponse,
    privileged: ALL_PRIVILEGED,
    handler: async (ctx): Promise<SyncResult> => runSyncRound(ctx, "full"),
  }),

  bridgeFastSync: defineAction({
    description:
      "Fast bridge sync round: follows up in-flight bridge jobs only, grouped by their pairing slot and delivered through each slot's own tunnel (delivers finished results, re-sends failures, cleans up); never pulls new jobs. Skips harmlessly when no slot is configured, and returns skipped/no_change without notifying open pages when nothing was in flight or nothing changed.",
    request: z.object({}),
    response: syncResponse,
    privileged: ALL_PRIVILEGED,
    handler: async (ctx): Promise<SyncResult> => runSyncRound(ctx, "fast"),
  }),

  bridgeSetConfig: defineAction({
    description:
      "Saves one pairing slot's config (slot 1 or 2, default 1): the local canvas tunnel base URL and bridge token for that slot only, after a 10-second probe of the local side (the same probe backup-restore uses) — a 401 rejects the save with nothing stored, an unreachable local side saves and returns probe {status:'unreachable', message} as a warning, success returns probe {status:'ok'}; label-only renames and clear skip probing (probe {status:'skipped'}). Saving a new token or a successful probe clears the slot's auth backoff. The token is only ever returned masked. Optional label renames that slot only (trimmed, max 30 chars; empty string clears the custom name back to the default); omitting label leaves the existing name untouched, and a label-only call (label given, baseUrl empty) renames without requiring the slot to be paired. clear=true wipes that slot's pairing, name, online/error state, error history and auth backoff back to a fresh unconfigured state and leaves the other slot untouched.",
    request: z.object({
      baseUrl: z.string().max(300),
      token: z.string().max(300).optional(),
      label: z.string().max(30).optional(),
      clear: z.boolean().optional(),
      slot: slotArg,
    }),
    response: z.object({
      configured: z.boolean(),
      baseUrl: z.string(),
      tokenMasked: z.string(),
      slot: z.number(),
      label: z.string(),
      probe: probeResponse,
    }),
    handler: async (ctx, args) => {
      const db = ctx.db<typeof schema>();
      const slot = toSlot(args.slot);
      if (args.clear) {
        await updateBridgeConfig(db, slot, {
          baseUrl: "",
          token: "",
          label: "",
          lastOnlineAt: null,
          lastError: null,
          lastErrorAt: null,
          consecutiveAuthFailures: 0,
          authPausedUntil: null,
          recentErrors: "[]",
          syncLeaseUntil: null,
          syncLeaseOwner: null,
        });
        ctx.invalidateQueries();
        return {
          configured: false,
          baseUrl: "",
          tokenMasked: "",
          slot,
          label: "",
          probe: { status: "skipped" as const },
        };
      }
      // 只改名：传了 label 且没给地址时只更新名称，不要求该槽位
      // 已配对；名称去首尾空白后保存，空字符串即恢复缺省名。
      if (args.label !== undefined && !args.baseUrl.trim()) {
        const config = await updateBridgeConfig(db, slot, {
          label: args.label.trim(),
        });
        ctx.invalidateQueries();
        return {
          configured: Boolean(config.baseUrl && config.token),
          baseUrl: config.baseUrl,
          tokenMasked: maskBridgeToken(config.token),
          slot,
          label: config.label,
          probe: { status: "skipped" as const },
        };
      }
      const baseUrl = normalizeBridgeBaseUrl(args.baseUrl);
      let parsed: URL | null = null;
      try {
        parsed = baseUrl ? new URL(baseUrl) : null;
      } catch {
        parsed = null;
      }
      if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
        throw new Error("桥地址无效：请填写本地画布的隧道地址（http/https）");
      }
      const existing = await getBridgeConfig(db, slot);
      const token =
        args.token && args.token.trim() ? args.token : existing.token;
      if (!token) throw new Error("请填写桥令牌");
      // Probe before writing, exactly like backup-restore: a 401
      // means the token is wrong — refuse and store nothing (label
      // included). Unreachable saves with a warning: the pairing
      // may be right and the local side simply down.
      const probe = await probePairing(baseUrl, token);
      if (probe.status === "auth") {
        throw new Error(probe.message ?? "桥令牌被本地拒绝，请核对令牌");
      }
      const config = await updateBridgeConfig(db, slot, {
        baseUrl,
        token,
        ...(args.label !== undefined ? { label: args.label.trim() } : {}),
        // A new token or a proven-good probe ends any auth pause.
        ...(token !== existing.token || probe.status === "ok"
          ? { consecutiveAuthFailures: 0, authPausedUntil: null }
          : {}),
      });
      ctx.invalidateQueries();
      return {
        configured: true,
        baseUrl: config.baseUrl,
        tokenMasked: maskBridgeToken(config.token),
        slot,
        label: config.label,
        probe,
      };
    },
  }),

  bridgeMovePairing: defineAction({
    description:
      "Moves one pairing slot's pairing (tunnel base URL, bridge token, and custom name label) wholesale to the other slot, entirely server-side: the token is copied verbatim inside the server and only ever returned masked. The target slot's online/error state and sync lease are reset so it restarts as the new pairing; with clearFrom (default true) the source slot is wiped back to unconfigured, name included. Job records and their pairing ownership are never touched. Rejects when the source slot is not configured or both slots are the same.",
    request: z.object({
      fromSlot: z
        .number()
        .int()
        .min(1)
        .max(2)
        .describe("Source pairing slot: 1 or 2"),
      toSlot: z
        .number()
        .int()
        .min(1)
        .max(2)
        .describe("Target pairing slot: 1 or 2, must differ from fromSlot"),
      clearFrom: z
        .boolean()
        .optional()
        .describe("Wipe the source slot after the move (default true)"),
    }),
    response: z.object({
      from: pairingSummary,
      to: pairingSummary,
    }),
    handler: async (ctx, args) => {
      const db = ctx.db<typeof schema>();
      const from = toSlot(args.fromSlot);
      const to = toSlot(args.toSlot);
      if (from === to) {
        throw new Error("源槽位与目标槽位不能相同");
      }
      const source = await getBridgeConfig(db, from);
      if (!source.baseUrl || !source.token) {
        throw new Error(`配对 ${from} 未配对，无法迁移`);
      }
      const clearFrom = args.clearFrom ?? true;
      // Copy verbatim into the target; its online/error/lease state
      // resets so the target restarts under the moved pairing.
      await updateBridgeConfig(db, to, {
        baseUrl: source.baseUrl,
        token: source.token,
        label: source.label,
        lastOnlineAt: null,
        lastError: null,
        lastErrorAt: null,
        consecutiveAuthFailures: 0,
        authPausedUntil: null,
        recentErrors: "[]",
        syncLeaseUntil: null,
        syncLeaseOwner: null,
      });
      if (clearFrom) {
        await updateBridgeConfig(db, from, {
          baseUrl: "",
          token: "",
          label: "",
          lastOnlineAt: null,
          lastError: null,
          lastErrorAt: null,
          consecutiveAuthFailures: 0,
          authPausedUntil: null,
          recentErrors: "[]",
          syncLeaseUntil: null,
          syncLeaseOwner: null,
        });
      }
      ctx.invalidateQueries();
      const summarize = async (slot: PairingSlot) => {
        const config = await getBridgeConfig(db, slot);
        return {
          slot,
          label: config.label,
          configured: Boolean(config.baseUrl && config.token),
          baseUrl: config.baseUrl,
          tokenMasked: maskBridgeToken(config.token),
        };
      };
      return { from: await summarize(from), to: await summarize(to) };
    },
  }),

  bridgeStatus: defineAction({
    description:
      "Reports the bridge pairing state for both slots: a pairings array with each slot's custom name label (raw stored value, empty when never renamed), configured flag, connection state computed at response time (unpaired when the slot has no address/token, connected when its last successful sync was within 30 seconds, otherwise disconnected), tunnel base URL, masked token, last online/error, lease state, auth-backoff state (authPaused/authPausedUntil/consecutiveAuthFailures), the last 5 distinct error states (recentErrors, newest first, write-deduped so repeats never churn), and per-slot health derived from the job ledger (lastSuccessfulJobAt, success24h, failed24h); the top-level fields mirror slot 1 for compatibility; plus global job counts by state (including how many failed records can be cleared) and the 10 most recent jobs, each tagged with its pairing slot.",
    request: z.object({}),
    response: z.object({
      configured: z.boolean(),
      baseUrl: z.string(),
      tokenMasked: z.string(),
      pending: z.number(),
      inFlight: z.number(),
      failed: z.number(),
      cleaned: z.number(),
      clearableFailed: z.number(),
      lastOnlineAt: z.string().nullable(),
      lastError: z.string().nullable(),
      lastErrorAt: z.string().nullable(),
      leaseHeld: z.boolean(),
      pairings: z.array(pairingStatus),
      recentJobs: z.array(
        z.object({
          jobId: z.string(),
          kind: z.string(),
          status: z.string(),
          error: z.string().nullable(),
          genSize: z.string().nullable(),
          pairing: z.number(),
          createdAt: z.string(),
          updatedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const iso = (ms: number | null) =>
        ms != null ? new Date(ms).toISOString() : null;
      const now = Date.now();
      const pairings = await Promise.all(
        PAIRING_SLOTS.map(async (slot) => {
          const config = await getBridgeConfig(db, slot);
          const health = await getPairingHealth(db, slot, now);
          const paused = authPaused(config, now);
          return {
            slot,
            label: config.label,
            configured: Boolean(config.baseUrl && config.token),
            connection: pairingConnection(config, now),
            baseUrl: config.baseUrl,
            tokenMasked: maskBridgeToken(config.token),
            lastOnlineAt: iso(config.lastOnlineAt),
            lastError: config.lastError,
            lastErrorAt: iso(config.lastErrorAt),
            leaseHeld:
              config.syncLeaseUntil != null && config.syncLeaseUntil > now,
            authPaused: paused,
            authPausedUntil: paused ? iso(config.authPausedUntil) : null,
            consecutiveAuthFailures: config.consecutiveAuthFailures,
            recentErrors: parseRecentErrors(config.recentErrors).map(
              (entry) => ({
                kind: entry.kind,
                error: entry.error,
                at: new Date(entry.at).toISOString(),
              }),
            ),
            lastSuccessfulJobAt: iso(health.lastSuccessfulJobAt),
            success24h: health.success24h,
            failed24h: health.failed24h,
          };
        }),
      );
      const [queued, working, done, failed, cleaned, clearableFailed, recent] =
        await Promise.all([
          countBridgeJobsByStatus(db, "queued"),
          countBridgeJobsByStatus(db, "working"),
          countBridgeJobsByStatus(db, "done"),
          countBridgeJobsByStatus(db, "failed"),
          countBridgeJobsByStatus(db, "cleaned"),
          countClearableFailedJobs(db),
          listRecentBridgeJobs(db, 10),
        ]);
      const first = pairings[0];
      return {
        configured: first?.configured ?? false,
        baseUrl: first?.baseUrl ?? "",
        tokenMasked: first?.tokenMasked ?? "",
        pending: queued,
        inFlight: working + done,
        failed,
        cleaned,
        clearableFailed,
        lastOnlineAt: first?.lastOnlineAt ?? null,
        lastError: first?.lastError ?? null,
        lastErrorAt: first?.lastErrorAt ?? null,
        leaseHeld: first?.leaseHeld ?? false,
        pairings,
        recentJobs: recent.map((row) => ({
          jobId: row.jobId,
          kind: row.kind,
          status: row.status,
          error: row.error,
          genSize: row.genSize,
          pairing: slotOfPairingId(row.pairingId),
          createdAt: new Date(row.createdAt).toISOString(),
          updatedAt: new Date(row.updatedAt).toISOString(),
        })),
      };
    },
  }),

  bridgeClearFailed: defineAction({
    description:
      "Clears failed bridge records: permanently deletes jobs still in failed state plus cleaned/delivered rows that still carry a failure error, tearing down their job directories. Successful and in-flight jobs are kept. (Full sync rounds also delete such records automatically once untouched for over 30 days.) Returns how many records were deleted.",
    request: z.object({}),
    response: clearFailedResponse,
    privileged: [Contracts.deleteJobDir],
    handler: async (ctx): Promise<ClearFailedResult> =>
      clearFailedRecords(ctx),
  }),

  bridgeCreateBackup: defineAction({
    description:
      "Snapshots both pairing slots' current config (label, tunnel base URL, bridge token) into a backup record stored in this space's own database (bridge_backups, newest 10 kept — creating an 11th deletes the oldest). The backup row holds the token in PLAINTEXT, the same exposure as the bridge_config rows themselves; it lives only inside this space's database and is never sent anywhere else (there is no export/download). An unpaired slot is recorded as unpaired (empty address/token, name kept). Rejects with '两个配对都未配对，无可备份' when neither slot is paired. Returns the new record's id and createdAt (ISO).",
    request: z.object({}),
    response: z.object({
      id: z.string(),
      createdAt: z.string(),
    }),
    handler: async (ctx) => {
      const db = ctx.db<typeof schema>();
      const pairings = await Promise.all(
        PAIRING_SLOTS.map(async (slot) => {
          const config = await getBridgeConfig(db, slot);
          const configured = Boolean(config.baseUrl && config.token);
          return {
            slot,
            label: config.label,
            baseUrl: configured ? config.baseUrl : "",
            token: configured ? config.token : "",
          };
        }),
      );
      if (pairings.every((entry) => !entry.baseUrl || !entry.token)) {
        throw new Error("两个配对都未配对，无可备份");
      }
      const row = await insertBridgeBackup(
        db,
        JSON.stringify({ pairings }),
      );
      ctx.invalidateQueries();
      return { id: row.id, createdAt: new Date(row.createdAt).toISOString() };
    },
  }),

  bridgeListBackups: defineAction({
    description:
      "Lists the pairing-config backup records stored in this space's database, newest first. Each record returns only its id, createdAt (ISO) and a per-slot summary {slot, label, configured} — never the token or tunnel address (backup rows hold plaintext tokens inside this database only; the list surface does not need them).",
    request: z.object({}),
    response: z.object({
      backups: z.array(
        z.object({
          id: z.string(),
          createdAt: z.string(),
          pairings: z.array(
            z.object({
              slot: z.number(),
              label: z.string(),
              configured: z.boolean(),
            }),
          ),
        }),
      ),
    }),
    handler: async (ctx) => {
      const db = ctx.db<typeof schema>();
      const rows = await listBridgeBackups(db);
      return {
        backups: rows.map((row) => ({
          id: row.id,
          createdAt: new Date(row.createdAt).toISOString(),
          pairings: parseBackupPayload(row.payload).map((entry) => ({
            slot: entry.slot,
            label: entry.label,
            configured: Boolean(entry.baseUrl && entry.token),
          })),
        })),
      };
    },
  }),

  bridgeRestoreBackup: defineAction({
    description:
      "Restores a pairing-config backup record (by backupId) from this space's database: each slot that was paired in the backup is written back verbatim (tunnel base URL, bridge token, name label) after a 10-second probe of the local side — a 401 refuses that slot (not saved, reported in its result), an unreachable local side saves with a warning probe, success saves normally. Slots unpaired in the backup are skipped untouched (skipped=true). Returns per-slot results {slot, saved, skipped, probe}. Rejects when the backup record does not exist. Backup rows hold plaintext tokens inside this database only and are never sent anywhere else.",
    request: z.object({
      backupId: z.string().min(1).max(100),
    }),
    response: z.object({
      results: z.array(
        z.object({
          slot: z.number(),
          saved: z.boolean(),
          skipped: z.boolean(),
          probe: probeResponse,
        }),
      ),
    }),
    handler: async (ctx, args) => {
      const db = ctx.db<typeof schema>();
      const row = await getBridgeBackup(db, args.backupId);
      if (!row) throw new Error("备份记录不存在");
      const results: {
        slot: number;
        saved: boolean;
        skipped: boolean;
        probe: ProbeOutcome;
      }[] = [];
      for (const entry of parseBackupPayload(row.payload)) {
        const slot = entry.slot;
        if (!entry.baseUrl || !entry.token) {
          results.push({
            slot,
            saved: false,
            skipped: true,
            probe: {
              status: "skipped",
              message: "备份里该槽位未配对，已跳过",
            },
          });
          continue;
        }
        const baseUrl = normalizeBridgeBaseUrl(entry.baseUrl);
        let parsed: URL | null = null;
        try {
          parsed = new URL(baseUrl);
        } catch {
          parsed = null;
        }
        if (
          !parsed ||
          (parsed.protocol !== "http:" && parsed.protocol !== "https:")
        ) {
          results.push({
            slot,
            saved: false,
            skipped: false,
            probe: {
              status: "skipped",
              message: "备份里隧道地址无效（须为 http/https），未恢复",
            },
          });
          continue;
        }
        const probe = await probePairing(baseUrl, entry.token);
        if (probe.status === "auth") {
          results.push({ slot, saved: false, skipped: false, probe });
          continue;
        }
        await updateBridgeConfig(db, slot, {
          baseUrl,
          token: entry.token,
          label: entry.label,
          consecutiveAuthFailures: 0,
          authPausedUntil: null,
        });
        results.push({ slot, saved: true, skipped: false, probe });
      }
      if (results.some((r) => r.saved)) ctx.invalidateQueries();
      return { results };
    },
  }),

  bridgeDeleteBackup: defineAction({
    description:
      "Deletes one pairing-config backup record (by backupId) from this space's database. Rejects when the backup record does not exist. Current pairing config is untouched.",
    request: z.object({
      backupId: z.string().min(1).max(100),
    }),
    response: z.object({
      deleted: z.boolean(),
    }),
    handler: async (ctx, args) => {
      const db = ctx.db<typeof schema>();
      const deleted = await deleteBridgeBackup(db, args.backupId);
      if (!deleted) throw new Error("备份记录不存在");
      ctx.invalidateQueries();
      return { deleted: true };
    },
  }),

  completeBridgeJob: defineAction({
    description:
      "Delivery callback for a spawned bridge generation task: records the finished media file (which must live inside the job's own working directory) as the job's result and marks the job done. Repeated calls after settlement are idempotent.",
    request: z.object({
      jobId: z.string().min(1).max(300),
      filePath: z.string().min(1).max(1000),
      title: z.string().max(300).optional(),
    }),
    response: settleResponse,
    privileged: [
      Contracts.ensureJobDir,
      Contracts.readJobFile,
      Contracts.probeJobFile,
    ],
    handler: async (ctx, args): Promise<SettleResult> =>
      settleComplete(ctx, args),
  }),

  failBridgeJob: defineAction({
    description:
      "Failure callback for a spawned bridge generation task: marks a queued/working bridge job failed with the given error. Repeated calls after settlement are ignored.",
    request: z.object({
      jobId: z.string().min(1).max(300),
      error: z.string().min(1).max(2000),
    }),
    response: settleResponse,
    handler: async (ctx, args): Promise<SettleResult> => settleFail(ctx, args),
  }),
} satisfies ActionsModule;

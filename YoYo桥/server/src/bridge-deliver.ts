// bridge-deliver.ts — 桥的回送与清理：在途任务的跟进（把行上存着
// 的结果回送本地）、回送后清理作业目录并把行瘦身为审计记录；外加
// 全量轮次的对账：本地待处理列表里已经消失的 queued 行（用户在
// 本地停止/取消、桥还没领取派发）结算为 failed，随后走正常 fail
// 回送路径收尾，不再永久冻结在待处理。
// 两个配对槽位互不干扰：对账只结算本槽位的 queued 行（拿本槽位
// 本轮的 pending 列表比），跟进只处理本槽位的在途行、用本槽位
// 的 transport 回送；错误写回本槽位的 config 行。
// 状态机转换一律经 bridge-store 的守卫转换，本文件不直写 status。

import type { Ctx } from "@hatch/space-sdk";
import { Contracts } from "@space/privileged";
import { eq } from "drizzle-orm";
import * as schema from "./schema";
import {
getBridgeJob,
listBridgeJobsByStatus,
recordSlotError,
transitionBridgeJob,
type BridgeJobRow,
type Db,
type PairingSlot,
} from "./bridge-store";
import {
BridgeAuthError,
BridgeUnreachableError,
bridgeErrorKind,
type BridgeResultReply,
type BridgeTransport,
} from "./bridge-transport";
import { errMsg } from "./bridge-executor";

const MAX_FOLLOW_UP_PER_ROUND = 10;

export type SyncCounts = {
  claimed: number;
  dispatched: number;
  delivered: number;
  cleaned: number;
  failed: number;
  /** Failed records deleted by the 30-day retention sweep (full
   * rounds only; see actions.ts). */
  expired: number;
};

export function zeroCounts(): SyncCounts {
  return {
    claimed: 0,
    dispatched: 0,
    delivered: 0,
    cleaned: 0,
    failed: 0,
    expired: 0,
  };
}

/** Tears down a delivered job's working directory (best-effort) and
 * slim-marks its audit row cleaned: payload and result payloads are
 * dropped, only the ledger facts (jobId / kind / status / error /
 * genSize / timestamps) stay. */
export async function cleanupJob(
  ctx: Ctx,
  db: Db,
  row: BridgeJobRow,
  counts: SyncCounts,
): Promise<void> {
  if (row.jobDir) {
    try {
      await ctx.executePrivileged(Contracts.deleteJobDir, {
        dirName: row.jobDir,
      });
    } catch {
      // Directory cleanup is best-effort; the row still slim-marks.
    }
  }
  await db
    .update(schema.bridgeJobs)
    .set({
      payload: "{}",
      resultText: null,
      resultFilePath: null,
      updatedAt: Date.now(),
    })
    .where(eq(schema.bridgeJobs.jobId, row.jobId));
  if (await transitionBridgeJob(db, row.jobId, ["delivered"], "cleaned")) {
    counts.cleaned += 1;
  }
}

async function deliverFailRow(
  ctx: Ctx,
  db: Db,
  transport: BridgeTransport,
  row: BridgeJobRow,
  counts: SyncCounts,
): Promise<void> {
  await transport.postFail(row.jobId, row.error ?? "生成失败");
  if (await transitionBridgeJob(db, row.jobId, ["failed"], "delivered")) {
    counts.failed += 1;
    counts.delivered += 1;
    const fresh = await getBridgeJob(db, row.jobId);
    await cleanupJob(ctx, db, fresh ?? row, counts);
  }
}

/** Handles a local-side {status:"failed"} answer to a result post:
 * the job flips to failed with the local error, that failure is
 * posted back through the fail path, and the row walks to cleaned. */
async function settleResultRejected(
  ctx: Ctx,
  db: Db,
  transport: BridgeTransport,
  row: BridgeJobRow,
  reply: BridgeResultReply,
  counts: SyncCounts,
): Promise<void> {
  const error = reply.error ?? "本地落地失败";
  await transitionBridgeJob(db, row.jobId, ["done"], "failed", { error });
  counts.failed += 1;
  const fresh = await getBridgeJob(db, row.jobId);
  if (fresh && fresh.status === "failed") {
    await transport.postFail(row.jobId, error);
    if (await transitionBridgeJob(db, row.jobId, ["failed"], "delivered")) {
      counts.delivered += 1;
      const deliveredRow = await getBridgeJob(db, row.jobId);
      await cleanupJob(ctx, db, deliveredRow ?? fresh, counts);
    }
  }
}

async function settleResultAccepted(
  ctx: Ctx,
  db: Db,
  row: BridgeJobRow,
  counts: SyncCounts,
): Promise<void> {
  if (await transitionBridgeJob(db, row.jobId, ["done"], "delivered")) {
    counts.delivered += 1;
    const fresh = await getBridgeJob(db, row.jobId);
    await cleanupJob(ctx, db, fresh ?? row, counts);
  }
}

async function followUpRow(
  ctx: Ctx,
  db: Db,
  transport: BridgeTransport,
  row: BridgeJobRow,
  counts: SyncCounts,
): Promise<void> {
  if (row.status === "failed") {
    await deliverFailRow(ctx, db, transport, row, counts);
    return;
  }
  if (row.status !== "done") return; // working: still in flight, leave it
  if (row.resultType === "text") {
    const reply = await transport.postResultText(
      row.jobId,
      row.resultText ?? "",
    );
    if (reply.status === "done") {
      await settleResultAccepted(ctx, db, row, counts);
    } else if (reply.status === "failed") {
      await settleResultRejected(ctx, db, transport, row, reply, counts);
    }
    return;
  }
  if (row.resultType === "media") {
    if (!row.resultFilePath) return; // No bytes to send yet; next round
    const file = await ctx.executePrivileged(Contracts.readJobFile, {
      path: row.resultFilePath,
    });
    const bytes = Buffer.from(file.dataBase64, "base64");
    const reply = await transport.postResultMedia(row.jobId, {
      fileName:
        row.resultFileName ??
        row.resultFilePath.split("/").filter(Boolean).pop() ??
        "result",
      title: row.resultTitle,
      contentType: row.resultContentType ?? file.contentType,
      bytes,
    });
    if (reply.status === "done") {
      await settleResultAccepted(ctx, db, row, counts);
    } else if (reply.status === "failed") {
      await settleResultRejected(ctx, db, transport, row, reply, counts);
    }
  }
}

// ---------------------------------------------------------------------------
// Orphan reconciliation (full rounds only)
// ---------------------------------------------------------------------------

/** How long a queued row must have gone untouched before its absence
 * from the local pending list is read as a local cancellation. The
 * grace window keeps a row that is merely waiting behind the
 * per-round claim cap (or mid-retry) from being settled on a single
 * round's snapshot. */
export const ORPHANED_QUEUED_GRACE_MS = 60_000;

export const ORPHANED_QUEUED_ERROR =
  "本地已取消该任务：桥侧对账时本地待处理列表已无此任务，自动结算（未执行）";

const MAX_RECONCILE_PER_ROUND = 10;

/** Settles queued rows one slot's local side no longer offers. The
 * caller passes the jobId set from THIS slot's successful
 * /bridge/pending fetch this round — reconciliation never runs on
 * a stale or failed fetch, so absence here means that slot's local
 * side has dropped the job (stopped or cancelled before the bridge
 * claimed it). Only rows owned by `slot` are considered: the other
 * slot's pending list can never settle this slot's rows, and vice
 * versa. Settled rows land in `failed` with the reason on the row;
 * the round's follow-up phase then delivers that failure through
 * the normal fail path and the row walks on to cleaned, exactly
 * like any other failed job. */
export async function reconcileOrphanedQueued(
  db: Db,
  slot: PairingSlot,
  pendingJobIds: ReadonlySet<string>,
  now: number = Date.now(),
): Promise<void> {
  const queued = await listBridgeJobsByStatus(db, ["queued"], undefined, slot);
  let settled = 0;
  for (const row of queued) {
    if (settled >= MAX_RECONCILE_PER_ROUND) break;
    if (pendingJobIds.has(row.jobId)) continue;
    if (now - row.updatedAt < ORPHANED_QUEUED_GRACE_MS) continue;
    if (
      await transitionBridgeJob(db, row.jobId, ["queued"], "failed", {
        error: ORPHANED_QUEUED_ERROR,
      })
    ) {
      settled += 1;
    }
  }
}

// ---------------------------------------------------------------------------
// Stale working watchdog
// ---------------------------------------------------------------------------

/** A working row untouched this long has lost its executor (spawned
 * task died without calling complete/fail): settle it failed so it
 * stops freezing in 执行中 forever. Done rows never time out —
 * their result is already on the row, only delivery is pending. */
export const STALE_WORKING_MS = 30 * 60_000;

export const STALE_WORKING_ERROR =
  "执行超时：在途超过 30 分钟未回调，已自动结算";

/** Settles one slot's stale working rows to failed; the same
 * round's follow-up then delivers the failure through the normal
 * fail path. A late complete/fail callback after settlement is
 * idempotent (settleComplete/settleFail ignore settled rows). */
export async function settleStaleWorking(
  db: Db,
  slot: PairingSlot,
  now: number = Date.now(),
): Promise<number> {
  const working = await listBridgeJobsByStatus(db, ["working"], undefined, slot);
  let settled = 0;
  for (const row of working) {
    if (settled >= MAX_FOLLOW_UP_PER_ROUND) break;
    if (now - row.updatedAt <= STALE_WORKING_MS) continue;
    if (
      await transitionBridgeJob(db, row.jobId, ["working"], "failed", {
        error: STALE_WORKING_ERROR,
      })
    ) {
      settled += 1;
    }
  }
  return settled;
}

/** In-flight follow-up for ONE slot, shared by both sync modes:
 * only that slot's rows are followed up, through that slot's
 * transport, and errors land on that slot's config row (via
 * recordSlotError: the same error repeating every round keeps its
 * first-seen time). An unreachable local side stops this slot's
 * remaining deliveries (rows keep their state for the next round)
 * and flags the slot aborted; the other slot's round is
 * unaffected. Any other per-row failure is recorded and the round
 * moves on. errorRecorded tells the caller this round saw a slot
 * error, so a full round must not clear the error state at its
 * end; authFailed tells it this round was rejected with 401
 * (counted once per round toward the auth backoff). */
export async function followUpInFlight(
  ctx: Ctx,
  db: Db,
  slot: PairingSlot,
  transport: BridgeTransport,
  counts: SyncCounts,
): Promise<{ aborted: boolean; errorRecorded: boolean; authFailed: boolean }> {
  // Watchdog first: stale working rows settle to failed, then the
  // listing below picks them up for fail delivery this same round.
  await settleStaleWorking(db, slot);
  const rows = await listBridgeJobsByStatus(
    db,
    ["working", "done", "failed"],
    MAX_FOLLOW_UP_PER_ROUND,
    slot,
  );
  let errorRecorded = false;
  let authFailed = false;
  for (const row of rows) {
    try {
      await followUpRow(ctx, db, transport, row, counts);
    } catch (err) {
      errorRecorded = true;
      if (err instanceof BridgeAuthError) authFailed = true;
      await recordSlotError(db, slot, bridgeErrorKind(err), errMsg(err));
      if (err instanceof BridgeUnreachableError) {
        return { aborted: true, errorRecorded, authFailed };
      }
    }
  }
  return { aborted: false, errorRecorded, authFailed };
}

// bridge-store.ts — 桥的数据事实源：bridge_config 两行配对配置
// （槽位 1 = 'bridge-1'、槽位 2 = 'bridge-2'，各自独立的地址/令牌/
// 在线与错误/同步租约）、bridge_jobs 任务台账（守卫式状态机，每行
// 带 pairing_id 标明归属槽位；存量行 pairing_id 为空一律按槽位 1）、
// bridge_backups 配对配置备份记录（空间数据库内快照，只留最新 10
// 条，payload 含明文令牌，与 bridge_config 同一暴露面、不外传）。
// 桥任务是自包含记录：载荷与结果都存在行上，没有影子项目/节点。

import type { SpaceDb } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import * as schema from "./schema";

export type Db = SpaceDb<typeof schema>;
export type BridgeConfigRow = typeof schema.bridgeConfig.$inferSelect;
export type BridgeJobRow = typeof schema.bridgeJobs.$inferSelect;
export type BridgeJobStatus = BridgeJobRow["status"];

/** The bridge has exactly two pairing slots, numbered 1 and 2. */
export type PairingSlot = 1 | 2;

export const PAIRING_SLOTS: readonly PairingSlot[] = [1, 2];

/** bridge_config row id for a slot. */
export function configIdForSlot(slot: PairingSlot): string {
  return slot === 2 ? "bridge-2" : "bridge-1";
}

/** The pairing_id stored on job rows for a slot. */
export function pairingIdForSlot(slot: PairingSlot): string {
  return configIdForSlot(slot);
}

/** Which slot a stored pairing_id belongs to. Legacy rows predate
 * slots and carry null — they always count as slot 1. */
export function slotOfPairingId(
  pairingId: string | null | undefined,
): PairingSlot {
  return pairingId === "bridge-2" ? 2 : 1;
}

/** The effective pairing_id of a job row (legacy null → slot 1). */
export function effectivePairingId(row: BridgeJobRow): string {
  return pairingIdForSlot(slotOfPairingId(row.pairingId));
}

/** Reads one slot's config row, creating it with defaults on first
 * touch so every other store function can assume it exists. */
export async function getBridgeConfig(
  db: Db,
  slot: PairingSlot,
): Promise<BridgeConfigRow> {
  const id = configIdForSlot(slot);
  const rows = await db
    .select()
    .from(schema.bridgeConfig)
    .where(eq(schema.bridgeConfig.id, id))
    .limit(1);
  if (rows[0]) return rows[0];
  const now = Date.now();
  await db
    .insert(schema.bridgeConfig)
    .values({ id, updatedAt: now })
    .onConflictDoNothing();
  const again = await db
    .select()
    .from(schema.bridgeConfig)
    .where(eq(schema.bridgeConfig.id, id))
    .limit(1);
  return (
    again[0] ?? {
      id,
      label: "",
      baseUrl: "",
      token: "",
      lastOnlineAt: null,
      lastError: null,
      lastErrorAt: null,
      consecutiveAuthFailures: 0,
      authPausedUntil: null,
      recentErrors: "[]",
      syncLeaseUntil: null,
      syncLeaseOwner: null,
      updatedAt: now,
    }
  );
}

export async function updateBridgeConfig(
  db: Db,
  slot: PairingSlot,
  patch: Partial<Omit<BridgeConfigRow, "id" | "updatedAt">>,
): Promise<BridgeConfigRow> {
  await getBridgeConfig(db, slot);
  await db
    .update(schema.bridgeConfig)
    .set({ ...patch, updatedAt: Date.now() })
    .where(eq(schema.bridgeConfig.id, configIdForSlot(slot)));
  return getBridgeConfig(db, slot);
}

// ---------------------------------------------------------------------------
// Slot online/error state (single write source for sync rounds)
// ---------------------------------------------------------------------------
//
// lastError / lastErrorAt 的语义：当前错误状态与它首次出现的时刻。
// 同步每 5 秒一轮，同一条错误（例如隧道 530）会连着失败很多轮——
// 文本没变就不是新错误，绝不重写 lastErrorAt，否则数据库里的
// 错误时间永远是最新一轮的时刻，页面每轮拉取都拿到新数据、
// 整页重渲染，看起来像在不停刷新。错误状态只在真正变化时写：
// 新文本（或从无到有）记新时刻，恢复时清除。所有同步失败分支
// 一律经 recordSlotError 写，不许各自 updateBridgeConfig 拼
// lastError/lastErrorAt。

/** 错误分类：令牌被拒 / 连不上本地 / 其他。分类在传输层单点
 * 判定（bridge-transport 的 bridgeErrorKind），存储层只收分类
 * 结果写进历史，页面据此显示「令牌/连接/其他」。 */
export type SlotErrorKind = "auth" | "unreachable" | "other";

/** 一条错误历史：一个错误状态的首次出现。历史只记状态变化，
 * 不记每轮重复——同一条错误连败多少轮都只占一条、时刻不动，
 * 这是写侧去重：稳态轮次不重写 config 行，页面数据本身稳定，
 * 不需要任何显示层冻结/归一化去掩盖。 */
export type RecentErrorEntry = {
  kind: SlotErrorKind;
  error: string;
  at: number;
};

export const RECENT_ERRORS_LIMIT = 5;

/** 解析 recent_errors JSON；坏数据/旧格式一律当空历史，不抛错。 */
export function parseRecentErrors(raw: string | null | undefined): RecentErrorEntry[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const entries: RecentErrorEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const { kind, error, at } = item as Record<string, unknown>;
      if (
        (kind === "auth" || kind === "unreachable" || kind === "other") &&
        typeof error === "string" &&
        typeof at === "number"
      ) {
        entries.push({ kind, error, at });
      }
    }
    return entries.slice(0, RECENT_ERRORS_LIMIT);
  } catch {
    return [];
  }
}

/** Records a slot error state and its history entry. Same text as
 * the current error state (with its first-seen time stored) is a
 * no-op — the row is not touched at all, updatedAt and history
 * included, however many rounds repeat it. A genuinely new error
 * state (different text, or the same text returning after a clear)
 * updates lastError/lastErrorAt and prepends one history entry,
 * capped at RECENT_ERRORS_LIMIT. Returns whether the row changed. */
export async function recordSlotError(
  db: Db,
  slot: PairingSlot,
  kind: SlotErrorKind,
  message: string,
  now: number = Date.now(),
): Promise<boolean> {
  const config = await getBridgeConfig(db, slot);
  if (config.lastError === message && config.lastErrorAt != null) {
    // Same ongoing error state: no-op — except a one-time history
    // backfill for an error state that predates the history column
    // (its head entry is missing). The entry carries the original
    // first-seen time; after this single write, repeats are no-ops
    // again, so steady state still never rewrites the row.
    const history = parseRecentErrors(config.recentErrors);
    const head = history[0];
    if (head && head.error === message && head.at === config.lastErrorAt) {
      return false;
    }
    await updateBridgeConfig(db, slot, {
      recentErrors: JSON.stringify(
        [{ kind, error: message, at: config.lastErrorAt }, ...history].slice(
          0,
          RECENT_ERRORS_LIMIT,
        ),
      ),
    });
    return true;
  }
  const history = [
    { kind, error: message, at: now },
    ...parseRecentErrors(config.recentErrors),
  ].slice(0, RECENT_ERRORS_LIMIT);
  await updateBridgeConfig(db, slot, {
    lastError: message,
    lastErrorAt: now,
    recentErrors: JSON.stringify(history),
  });
  return true;
}

/** Clears a slot's current error state on recovery; the history
 * stays (it is the record of what happened). Already clear is a
 * no-op. Returns whether the row changed. */
export async function clearSlotError(
  db: Db,
  slot: PairingSlot,
): Promise<boolean> {
  const config = await getBridgeConfig(db, slot);
  if (config.lastError == null && config.lastErrorAt == null) return false;
  await updateBridgeConfig(db, slot, { lastError: null, lastErrorAt: null });
  return true;
}

/** Heartbeat: the slot's local side answered this round. Only
 * lastOnlineAt moves — clearing the error state is the caller's
 * decision at the end of a round that recorded no error, so a
 * claim/delivery error repeating every round is never cleared and
 * re-recorded (with a fresh time) in between. Connection判定
 * (pairingConnection) reads this heartbeat's recency. */
export async function recordSlotOnline(
  db: Db,
  slot: PairingSlot,
  now: number = Date.now(),
): Promise<void> {
  await updateBridgeConfig(db, slot, { lastOnlineAt: now });
}

// ---------------------------------------------------------------------------
// 401 backoff: a wrong token must not be retried every 5 seconds
// ---------------------------------------------------------------------------

/** Consecutive auth-failed rounds before the slot pauses. */
export const AUTH_FAILURE_LIMIT = 3;
/** How long a paused slot sends no requests at all. */
export const AUTH_PAUSE_MS = 15 * 60_000;

/** Counts one auth-failed round for the slot (callers count at most
 * once per round, however many requests in it were rejected). At
 * the limit the slot pauses for AUTH_PAUSE_MS: sync rounds skip it
 * entirely — zero requests — until the pause expires, after which
 * the counter starts fresh and must fail the limit again to
 * re-pause. Returns the new pause deadline, or null. */
export async function recordAuthFailure(
  db: Db,
  slot: PairingSlot,
  now: number = Date.now(),
): Promise<number | null> {
  const config = await getBridgeConfig(db, slot);
  const failures = config.consecutiveAuthFailures + 1;
  const pausedUntil =
    failures >= AUTH_FAILURE_LIMIT ? now + AUTH_PAUSE_MS : null;
  await updateBridgeConfig(db, slot, {
    consecutiveAuthFailures: failures,
    authPausedUntil: pausedUntil,
  });
  return pausedUntil;
}

/** Clears the auth backoff (successful probe/pending fetch, a new
 * token saved, a restore). Already clear is a no-op. */
export async function clearAuthBackoff(
  db: Db,
  slot: PairingSlot,
): Promise<boolean> {
  const config = await getBridgeConfig(db, slot);
  if (config.consecutiveAuthFailures === 0 && config.authPausedUntil == null) {
    return false;
  }
  await updateBridgeConfig(db, slot, {
    consecutiveAuthFailures: 0,
    authPausedUntil: null,
  });
  return true;
}

/** Whether the slot is inside its auth pause at `now`. An expired
 * pause reads as not paused; the sync round resets the counter
 * before probing again (see runSlotRound). */
export function authPaused(
  config: Pick<BridgeConfigRow, "authPausedUntil">,
  now: number,
): boolean {
  return config.authPausedUntil != null && config.authPausedUntil > now;
}

/** The only shape a bridge token may ever leave the server in: empty
 * stays empty, short tokens are fully masked, longer ones keep just
 * the first 3 and last 2 characters around a fixed bullet run. */
export function maskBridgeToken(token: string | null | undefined): string {
  if (!token) return "";
  if (token.length <= 6) return "••••••";
  return `${token.slice(0, 3)}••••${token.slice(-2)}`;
}

// ---------------------------------------------------------------------------
// Connection state (single source of truth, computed at response time)
// ---------------------------------------------------------------------------

/** A paired slot counts as connected while its last successful sync
 * is within this window. Sync rounds run every 5 seconds, so 30s
 * tolerates roughly six missed rounds before a slot reads as
 * disconnected — a single flaky round never flickers the badge. */
export const CONNECTION_ONLINE_WINDOW_MS = 30_000;

export type PairingConnection = "unpaired" | "connected" | "disconnected";

/** Pure connection判定 for one slot at moment `now` (ms epoch):
 * no base URL or no token → unpaired; paired but never online, or
 * last online older than the window → disconnected; paired and
 * last online within the window (boundary inclusive) → connected. */
export function pairingConnection(
  config: Pick<BridgeConfigRow, "baseUrl" | "token" | "lastOnlineAt">,
  now: number,
): PairingConnection {
  if (!config.baseUrl || !config.token) return "unpaired";
  if (config.lastOnlineAt == null) return "disconnected";
  return now - config.lastOnlineAt <= CONNECTION_ONLINE_WINDOW_MS
    ? "connected"
    : "disconnected";
}

// ---------------------------------------------------------------------------
// Job ledger
// ---------------------------------------------------------------------------

/** Inserts a freshly seen local job, stamped with the pairing slot
 * that claimed it. jobId is the idempotency key: a job the bridge
 * already knows returns false and is left untouched. */
export async function insertBridgeJob(
  db: Db,
  job: {
    jobId: string;
    kind: string;
    localProjectId: string | null;
    localNodeId: string | null;
    pairingId: string;
    payload: string;
  },
): Promise<boolean> {
  const now = Date.now();
  const inserted = await db
    .insert(schema.bridgeJobs)
    .values({
      jobId: job.jobId,
      kind: job.kind,
      localProjectId: job.localProjectId,
      localNodeId: job.localNodeId,
      pairingId: job.pairingId,
      payload: job.payload,
      status: "queued",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning({ jobId: schema.bridgeJobs.jobId });
  return inserted.length > 0;
}

export async function getBridgeJob(
  db: Db,
  jobId: string,
): Promise<BridgeJobRow | null> {
  const rows = await db
    .select()
    .from(schema.bridgeJobs)
    .where(eq(schema.bridgeJobs.jobId, jobId))
    .limit(1);
  return rows[0] ?? null;
}

/** The bridge job state machine's legal edges. queued may settle
 * synchronously at dispatch time (→ done/failed) or go in flight
 * (→ working); a working/done run may still flip to failed when the
 * local side rejects the delivered result; failed and done both end
 * at delivered (the outcome reached the local side), and delivered
 * ends at cleaned (the job directory is torn down, the row slimmed). */
const LEGAL_TRANSITIONS: Record<BridgeJobStatus, readonly BridgeJobStatus[]> = {
  queued: ["working", "done", "failed"],
  working: ["done", "failed", "delivered"],
  done: ["failed", "delivered"],
  failed: ["delivered"],
  delivered: ["cleaned"],
  cleaned: [],
};

export type BridgeJobPatch = Partial<
  Pick<
    BridgeJobRow,
    | "error"
    | "jobDir"
    | "resultType"
    | "resultText"
    | "resultFilePath"
    | "resultFileName"
    | "resultContentType"
    | "resultTitle"
    | "genSize"
  >
>;

/** Guarded state transition: the row moves to `toStatus` only while
 * its current status is one of `fromStatuses` AND the edge exists in
 * the state machine. Out-of-order moves return false — callers treat
 * that as "someone else already moved it" and stop. The final update
 * re-checks the status it validated, so a race cannot slip through. */
export async function transitionBridgeJob(
  db: Db,
  jobId: string,
  fromStatuses: readonly BridgeJobStatus[],
  toStatus: BridgeJobStatus,
  patch: BridgeJobPatch = {},
): Promise<boolean> {
  if (fromStatuses.length === 0) return false;
  const current = await getBridgeJob(db, jobId);
  if (!current) return false;
  if (!fromStatuses.includes(current.status)) return false;
  const legal = LEGAL_TRANSITIONS[current.status];
  if (!legal || !legal.includes(toStatus)) return false;
  const moved = await db
    .update(schema.bridgeJobs)
    .set({ status: toStatus, updatedAt: Date.now(), ...patch })
    .where(
      and(
        eq(schema.bridgeJobs.jobId, jobId),
        eq(schema.bridgeJobs.status, current.status),
      ),
    )
    .returning({ jobId: schema.bridgeJobs.jobId });
  return moved.length > 0;
}

/** Updates a job row's non-status fields (job dir, result pointers)
 * without touching the state machine. */
export async function patchBridgeJob(
  db: Db,
  jobId: string,
  patch: BridgeJobPatch,
): Promise<void> {
  await db
    .update(schema.bridgeJobs)
    .set({ updatedAt: Date.now(), ...patch })
    .where(eq(schema.bridgeJobs.jobId, jobId));
}

/** SQL condition matching rows owned by one slot. Slot 1 also owns
 * the legacy rows whose pairing_id is still null. */
function pairingWhere(slot: PairingSlot) {
  const id = pairingIdForSlot(slot);
  return slot === 1
    ? or(eq(schema.bridgeJobs.pairingId, id), isNull(schema.bridgeJobs.pairingId))
    : eq(schema.bridgeJobs.pairingId, id);
}

export async function listBridgeJobsByStatus(
  db: Db,
  statuses: readonly BridgeJobStatus[],
  limit?: number,
  slot?: PairingSlot,
): Promise<BridgeJobRow[]> {
  if (statuses.length === 0) return [];
  const statusWhere = inArray(schema.bridgeJobs.status, [...statuses]);
  const where = slot != null ? and(statusWhere, pairingWhere(slot)) : statusWhere;
  const query = db
    .select()
    .from(schema.bridgeJobs)
    .where(where)
    .orderBy(asc(schema.bridgeJobs.createdAt));
  return limit != null ? query.limit(limit) : query;
}

export async function listRecentBridgeJobs(
  db: Db,
  limit: number,
): Promise<BridgeJobRow[]> {
  return db
    .select()
    .from(schema.bridgeJobs)
    .orderBy(desc(schema.bridgeJobs.createdAt))
    .limit(limit);
}

export async function countBridgeJobsByStatus(
  db: Db,
  status: BridgeJobStatus,
): Promise<number> {
  const rows = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.bridgeJobs)
    .where(eq(schema.bridgeJobs.status, status));
  return rows[0]?.n ?? 0;
}

/** A row counts as a "failed record" the user can clear when it is
 * still in failed state, or it already walked to cleaned/delivered
 * but still carries a failure error (the audit ledger keeps the
 * error after cleanup, so a failed generation stays visible as a
 * cleaned row with an error until it is explicitly cleared). */
function clearableFailedWhere() {
  return or(
    eq(schema.bridgeJobs.status, "failed"),
    and(
      inArray(schema.bridgeJobs.status, ["cleaned", "delivered"]),
      isNotNull(schema.bridgeJobs.error),
    ),
  );
}

export async function listClearableFailedJobs(
  db: Db,
): Promise<BridgeJobRow[]> {
  const where = clearableFailedWhere();
  if (!where) return [];
  return db
    .select()
    .from(schema.bridgeJobs)
    .where(where)
    .orderBy(asc(schema.bridgeJobs.createdAt));
}

export async function countClearableFailedJobs(db: Db): Promise<number> {
  const where = clearableFailedWhere();
  if (!where) return 0;
  const rows = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.bridgeJobs)
    .where(where);
  return rows[0]?.n ?? 0;
}

/** Per-slot health, derived from the job ledger at read time —
 * no extra write fields to keep in sync. Success = done/delivered/
 * cleaned with no error; failure = failed, or cleaned/delivered
 * still carrying an error. The 24h counts key on createdAt. */
export type PairingHealth = {
  lastSuccessfulJobAt: number | null;
  success24h: number;
  failed24h: number;
};

export async function getPairingHealth(
  db: Db,
  slot: PairingSlot,
  now: number = Date.now(),
): Promise<PairingHealth> {
  const rows = await db
    .select()
    .from(schema.bridgeJobs)
    .where(pairingWhere(slot));
  const dayAgo = now - 24 * 60 * 60_000;
  let lastSuccessfulJobAt: number | null = null;
  let success24h = 0;
  let failed24h = 0;
  for (const row of rows) {
    const success =
      (row.status === "done" ||
        row.status === "delivered" ||
        row.status === "cleaned") &&
      row.error == null;
    const failure =
      row.status === "failed" ||
      ((row.status === "cleaned" || row.status === "delivered") &&
        row.error != null);
    if (success) {
      if (lastSuccessfulJobAt == null || row.updatedAt > lastSuccessfulJobAt) {
        lastSuccessfulJobAt = row.updatedAt;
      }
      if (row.createdAt >= dayAgo) success24h += 1;
    } else if (failure && row.createdAt >= dayAgo) {
      failed24h += 1;
    }
  }
  return { lastSuccessfulJobAt, success24h, failed24h };
}

/** Hard-deletes the given job rows. Returns how many were removed. */
export async function deleteBridgeJobsByIds(
  db: Db,
  jobIds: string[],
): Promise<number> {
  if (jobIds.length === 0) return 0;
  const deleted = await db
    .delete(schema.bridgeJobs)
    .where(inArray(schema.bridgeJobs.jobId, jobIds))
    .returning({ jobId: schema.bridgeJobs.jobId });
  return deleted.length;
}

// ---------------------------------------------------------------------------
// Sync lease (DB-backed, one per slot; action processes are stateless)
// ---------------------------------------------------------------------------

/** Takes one slot's sync lease when it is free or expired. The
 * conditional update is the whole lock: exactly one racing round
 * per slot can move that slot's syncLeaseUntil from an expired
 * value to its own deadline. Leases are per-slot, so a round on
 * slot 1 never blocks slot 2. */
export async function acquireSyncLease(
  db: Db,
  slot: PairingSlot,
  owner: string,
  ttlMs = 300_000,
): Promise<boolean> {
  await getBridgeConfig(db, slot);
  const now = Date.now();
  const taken = await db
    .update(schema.bridgeConfig)
    .set({
      syncLeaseUntil: now + ttlMs,
      syncLeaseOwner: owner,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.bridgeConfig.id, configIdForSlot(slot)),
        sql`(${schema.bridgeConfig.syncLeaseUntil} is null or ${schema.bridgeConfig.syncLeaseUntil} <= ${now})`,
      ),
    )
    .returning({ id: schema.bridgeConfig.id });
  return taken.length > 0;
}

export async function releaseSyncLease(
  db: Db,
  slot: PairingSlot,
  owner: string,
): Promise<void> {
  await db
    .update(schema.bridgeConfig)
    .set({ syncLeaseUntil: null, syncLeaseOwner: null, updatedAt: Date.now() })
    .where(
      and(
        eq(schema.bridgeConfig.id, configIdForSlot(slot)),
        eq(schema.bridgeConfig.syncLeaseOwner, owner),
      ),
    );
}

// ---------------------------------------------------------------------------
// Pairing-config backups (snapshots inside this space's database)
// ---------------------------------------------------------------------------

export type BridgeBackupRow = typeof schema.bridgeBackups.$inferSelect;

/** One slot's config as stored in a backup payload. An unpaired slot
 * is recorded with empty baseUrl/token (never a placeholder address);
 * its label is kept as-is. The token is plaintext, exactly as it sits
 * in bridge_config — backups never leave this database. */
export type BackupPairingEntry = {
  slot: PairingSlot;
  label: string;
  baseUrl: string;
  token: string;
};

/** Only the newest this many backup records are kept; creating one
 * more deletes the oldest. */
export const BACKUP_LIMIT = 10;

/** Parses a backup payload defensively into one entry per slot
 * (slot order 1, 2): anything malformed reads as an unpaired slot,
 * so a corrupt row can never restore a half-config. */
export function parseBackupPayload(
  raw: string | null | undefined,
): BackupPairingEntry[] {
  const bySlot = new Map<PairingSlot, BackupPairingEntry>();
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    const list = (parsed as { pairings?: unknown } | null)?.pairings;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const { slot, label, baseUrl, token } = item as Record<
          string,
          unknown
        >;
        if (slot !== 1 && slot !== 2) continue;
        bySlot.set(slot, {
          slot,
          label: typeof label === "string" ? label : "",
          baseUrl: typeof baseUrl === "string" ? baseUrl : "",
          token: typeof token === "string" ? token : "",
        });
      }
    }
  } catch {
    // Malformed JSON: every slot reads as unpaired.
  }
  return PAIRING_SLOTS.map(
    (slot) => bySlot.get(slot) ?? { slot, label: "", baseUrl: "", token: "" },
  );
}

/** Inserts one backup record and prunes to the newest BACKUP_LIMIT.
 * createdAt is kept strictly increasing (bumped past the current
 * maximum when several backups land in the same millisecond) so
 * newest-first ordering and oldest-first pruning are unambiguous. */
export async function insertBridgeBackup(
  db: Db,
  payload: string,
  now: number = Date.now(),
): Promise<BridgeBackupRow> {
  const maxRows = await db
    .select({
      at: sql<number | null>`max(${schema.bridgeBackups.createdAt})`,
    })
    .from(schema.bridgeBackups);
  const maxAt = maxRows[0]?.at ?? null;
  const createdAt = maxAt != null && maxAt >= now ? maxAt + 1 : now;
  const row: BridgeBackupRow = {
    id: crypto.randomUUID(),
    createdAt,
    payload,
  };
  await db.insert(schema.bridgeBackups).values(row);
  const all = await db
    .select({ id: schema.bridgeBackups.id })
    .from(schema.bridgeBackups)
    .orderBy(desc(schema.bridgeBackups.createdAt));
  const stale = all.slice(BACKUP_LIMIT).map((r) => r.id);
  if (stale.length > 0) {
    await db
      .delete(schema.bridgeBackups)
      .where(inArray(schema.bridgeBackups.id, stale));
  }
  return row;
}

/** All backup records, newest first (at most BACKUP_LIMIT exist). */
export async function listBridgeBackups(db: Db): Promise<BridgeBackupRow[]> {
  return db
    .select()
    .from(schema.bridgeBackups)
    .orderBy(desc(schema.bridgeBackups.createdAt));
}

export async function getBridgeBackup(
  db: Db,
  id: string,
): Promise<BridgeBackupRow | null> {
  const rows = await db
    .select()
    .from(schema.bridgeBackups)
    .where(eq(schema.bridgeBackups.id, id))
    .limit(1);
  return rows[0] ?? null;
}

/** Deletes one backup record; false when no such record exists. */
export async function deleteBridgeBackup(
  db: Db,
  id: string,
): Promise<boolean> {
  const deleted = await db
    .delete(schema.bridgeBackups)
    .where(eq(schema.bridgeBackups.id, id))
    .returning({ id: schema.bridgeBackups.id });
  return deleted.length > 0;
}

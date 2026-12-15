// Drizzle schema for the YoYo Bridge space.
//
// Three tables only — the bridge is deliberately self-contained (no
// canvas projects / nodes / graph): bridge_config holds one row per
// pairing slot (ids 'bridge-1' / 'bridge-2'); bridge_jobs is the job
// ledger, one row per local job, carrying its payload and its result
// until the result has been delivered back to the local side and the
// row is slimmed to its audit fields at cleanup. A job's pairing_id
// names the slot that claimed it ('bridge-1' / 'bridge-2'); rows
// written before slots existed have it null and count as slot 1.
// bridge_config also carries the 401 backoff state
// (consecutive_auth_failures / auth_paused_until, migration 0008)
// and recent_errors: a JSON array of the slot's last 5 distinct
// error states {kind, error, at}, written only on change (see
// recordSlotError in bridge-store) so steady-state rounds never
// rewrite the row. bridge_backups holds pairing-config snapshots taken inside this
// space's database (newest 10 kept): payload is JSON
// {pairings:[{slot,label,baseUrl,token}]} for both slots, token in
// plaintext — the same exposure as the bridge_config rows themselves,
// never sent anywhere outside this database.
//
// Timestamps are plain integer milliseconds (the bridge contract's
// wire shape), not timestamp-mode columns.

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const bridgeConfig = sqliteTable("bridge_config", {
  id: text("id").primaryKey(),
  label: text("label").notNull().default(""),
  baseUrl: text("base_url").notNull().default(""),
  token: text("token").notNull().default(""),
  lastOnlineAt: integer("last_online_at"),
  lastError: text("last_error"),
  lastErrorAt: integer("last_error_at"),
  consecutiveAuthFailures: integer("consecutive_auth_failures")
    .notNull()
    .default(0),
  authPausedUntil: integer("auth_paused_until"),
  recentErrors: text("recent_errors").notNull().default("[]"),
  syncLeaseUntil: integer("sync_lease_until"),
  syncLeaseOwner: text("sync_lease_owner"),
  updatedAt: integer("updated_at").notNull(),
});

export const bridgeJobs = sqliteTable("bridge_jobs", {
  jobId: text("job_id").primaryKey(),
  kind: text("kind").notNull(),
  status: text("status", {
    enum: ["queued", "working", "done", "failed", "delivered", "cleaned"],
  })
    .notNull()
    .default("queued"),
  localProjectId: text("local_project_id"),
  localNodeId: text("local_node_id"),
  pairingId: text("pairing_id"),
  payload: text("payload").notNull().default("{}"),
  jobDir: text("job_dir"),
  resultType: text("result_type", { enum: ["media", "text"] }),
  resultText: text("result_text"),
  resultFilePath: text("result_file_path"),
  resultFileName: text("result_file_name"),
  resultContentType: text("result_content_type"),
  resultTitle: text("result_title"),
  genSize: text("gen_size"),
  error: text("error"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const bridgeBackups = sqliteTable("bridge_backups", {
  id: text("id").primaryKey(),
  createdAt: integer("created_at").notNull(),
  payload: text("payload").notNull(),
});

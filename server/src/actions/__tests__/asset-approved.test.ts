import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "@hatch/space-sdk";
import * as schema from "../../schema";
import type { Db } from "../contracts";
import { AssetsActions } from "../assets";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "..", "..", "..", "drizzle");

async function makeDb(): Promise<Db> {
  const client = createClient({ url: ":memory:" });
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed) await client.execute(trimmed);
    }
  }
  return drizzle(client, { schema }) as Db;
}

function makeCtx(db: Db): Ctx {
  return {
    db: () => db as never,
    blobs: {
      put: async () => {},
      getUrl: async (k: string) => `/blobs/${k}`,
      delete: async () => {},
      head: async () => null,
      list: async () => [],
    },
    executePrivileged: (async () => ({})) as Ctx["executePrivileged"],
    invalidateQueries: () => {},
  } as unknown as Ctx;
}

describe("asset approval actions", () => {
  test("approveCanvasNodes creates or updates assets and respects project scope", async () => {
    const db = await makeDb();
    const ctx = makeCtx(db);

    await db.insert(schema.projects).values([
      { id: "p1", name: "Proj 1" },
      { id: "p2", name: "Proj 2" },
    ]);
    await db.insert(schema.canvasNodes).values([
      {
        id: "n1",
        projectId: "p1",
        type: "image",
        title: "Img 1",
        mediaBlobKey: "blob-1",
        mimeType: "image/png",
      },
      {
        id: "n2",
        projectId: "p1",
        type: "text",
        title: "Text 1",
        content: "hello",
      },
      {
        id: "g1",
        projectId: "p1",
        type: "group",
        title: "Group 1",
      },
      {
        id: "n3",
        projectId: "p2",
        type: "image",
        title: "Other Proj",
        mediaBlobKey: "blob-3",
      },
    ]);

    // Pre-existing asset matching n1 by mediaBlobKey should be updated, not duplicated.
    await db.insert(schema.assets).values({
      id: "a1",
      projectId: "p1",
      kind: "image",
      title: "Img 1",
      mediaBlobKey: "blob-1",
      approved: false,
    });

    const res = await AssetsActions.approveCanvasNodes.handler(ctx, {
      projectId: "p1",
      nodeIds: ["n1", "n2", "g1", "n3"],
      approved: true,
    });
    expect(res.count).toBe(2);

    const p1List = await AssetsActions.listAssets.handler(ctx, { projectId: "p1" });
    expect(p1List.assets).toHaveLength(2);
    expect(p1List.assets.every((a) => a.approved)).toBe(true);

    await AssetsActions.setAssetsApproved.handler(ctx, {
      projectId: "p1",
      ids: ["a1"],
      approved: false,
    });
    const afterUnapprove = await AssetsActions.listAssets.handler(ctx, { projectId: "p1" });
    const a1 = afterUnapprove.assets.find((a) => a.id === "a1");
    expect(a1?.approved).toBe(false);
  });
});

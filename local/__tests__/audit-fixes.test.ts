import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  isAllowedLocalWrite,
  safeDecodeURIComponent,
  serveFileWithRange,
} from "../http-guard";
import { openDb } from "../db";
import * as schema from "../../server/src/schema";
import { recoverOrphanedLocalTasks } from "../../server/src/actions/queue-sweep";

describe("local/http-guard", () => {
  test("blocks cross-site writes and DNS-rebinding Host headers, allows local same-origin", () => {
    const urlStr = "http://127.0.0.1:3737/actions";
    const url = new URL(urlStr);

    const sameOrigin = new Request(urlStr, {
      method: "POST",
      headers: {
        host: "127.0.0.1:3737",
        origin: "http://127.0.0.1:3737",
        "sec-fetch-site": "same-origin",
      },
    });
    expect(isAllowedLocalWrite(sameOrigin, url)).toBe(true);

    const noOriginLocal = new Request(urlStr, {
      method: "POST",
      headers: { host: "localhost:3737" },
    });
    expect(isAllowedLocalWrite(noOriginLocal, url)).toBe(true);

    const crossSiteOrigin = new Request(urlStr, {
      method: "POST",
      headers: {
        host: "127.0.0.1:3737",
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(isAllowedLocalWrite(crossSiteOrigin, url)).toBe(false);

    const nullOrigin = new Request(urlStr, {
      method: "POST",
      headers: { host: "127.0.0.1:3737", origin: "null" },
    });
    expect(isAllowedLocalWrite(nullOrigin, url)).toBe(false);

    const rebindHost = new Request(urlStr, {
      method: "POST",
      headers: { host: "evil.example:3737" },
    });
    expect(isAllowedLocalWrite(rebindHost, url)).toBe(false);
  });

  test("safeDecodeURIComponent returns null on malformed percent-encoding", () => {
    expect(safeDecodeURIComponent("hello%20world")).toBe("hello world");
    expect(safeDecodeURIComponent("%E0%A4%A")).toBeNull();
  });

  test("serveFileWithRange serves 206 partial content and 416 out-of-range", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yoyo-range-"));
    const filePath = join(dir, "sample.bin");
    writeFileSync(filePath, "0123456789");
    try {
      const partial = serveFileWithRange(
        new Request("http://127.0.0.1:3737/blobs/x", {
          headers: { range: "bytes=2-5" },
        }),
        filePath,
        "application/octet-stream",
      );
      expect(partial.status).toBe(206);
      expect(partial.headers.get("content-range")).toBe("bytes 2-5/10");
      expect(await partial.text()).toBe("2345");

      const invalid = serveFileWithRange(
        new Request("http://127.0.0.1:3737/blobs/x", {
          headers: { range: "bytes=20-30" },
        }),
        filePath,
        "application/octet-stream",
      );
      expect(invalid.status).toBe(416);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("recoverOrphanedLocalTasks", () => {
  test("recovers orphaned agy-/gweb- working nodes on startup while keeping bridge tasks", async () => {
    const { db } = openDb();
    const projectId = `proj-rec-${crypto.randomUUID()}`;
    const now = new Date();
    await db.insert(schema.projects).values({
      id: projectId,
      name: "recovery-test",
      workspaceDir: "",
      createdAt: now,
      updatedAt: now,
    });
    const agyNode = `n-agy-${crypto.randomUUID()}`;
    const gwebNode = `n-gweb-${crypto.randomUUID()}`;
    const bridgeNode = `n-bridge-${crypto.randomUUID()}`;
    await db.insert(schema.canvasNodes).values([
      {
        id: agyNode,
        projectId,
        type: "image",
        title: "agy",
        genStatus: "working",
        genTaskId: "agy-123",
        genStartedAt: now,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: gwebNode,
        projectId,
        type: "image",
        title: "gweb",
        genStatus: "working",
        genTaskId: "gweb-456",
        genStartedAt: now,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: bridgeNode,
        projectId,
        type: "image",
        title: "bridge",
        genStatus: "working",
        genTaskId: "job-789",
        genStartedAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const recovered = await recoverOrphanedLocalTasks(db as never);
    expect(recovered).toBeGreaterThanOrEqual(2);

    const [rAgy] = await db.select().from(schema.canvasNodes).where(eq(schema.canvasNodes.id, agyNode));
    const [rGweb] = await db.select().from(schema.canvasNodes).where(eq(schema.canvasNodes.id, gwebNode));
    const [rBridge] = await db.select().from(schema.canvasNodes).where(eq(schema.canvasNodes.id, bridgeNode));
    expect(rAgy?.genStatus).toBe("failed");
    expect(rGweb?.genStatus).toBe("failed");
    expect(rBridge?.genStatus).toBe("working");
  });
});

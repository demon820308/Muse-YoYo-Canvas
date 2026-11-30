import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

if (!process.env.YOYO_LOCAL_ROOT) {
  const root = mkdtempSync(resolve(tmpdir(), "yoyo-test-root-"));
  process.env.YOYO_LOCAL_ROOT = root;
  process.env.HATCH_SPACE_BLOB_DIR ??= resolve(root, "blobs");
  process.once("exit", () => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows file locks
    }
  });
} else {
  process.env.HATCH_SPACE_BLOB_DIR ??= resolve(process.env.YOYO_LOCAL_ROOT, "blobs");
}

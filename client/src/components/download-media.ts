/**
 * Save a media file to the device WITHOUT ever navigating the page.
 *
 * The old implementation's failure mode (Wei 2026-11-15, iPad): when
 * the byte fetch failed it fell back to clicking an anchor pointed
 * at the raw media URL — a cross-origin `download` attribute is
 * ignored, so the embedded browser navigated the whole space to the
 * file address and the shell came back with 「无法加载此空间」. And
 * even the primary path (blob object URL + anchor click) is treated
 * as a navigation by some in-app webviews, with the same result.
 *
 * So the bytes are always fetched first and the save never touches
 * a navigable URL:
 * - On touch-class devices (the shared test in ../device) whose
 *   browser can share files, the file goes through the system
 *   share sheet, where the user saves it to Files / Photos — the
 *   page never moves.
 * - Everywhere else, an in-page object URL + `download` anchor
 *   saves it in place.
 * A failed fetch simply reports "failed" — there is deliberately
 * no fallback that could navigate.
 */

import { isTouchClassDevice } from "../device";

export type MediaDownloadResult = "downloaded" | "shared" | "failed";

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "text/plain": "txt",
};

function fileNameFor(title: string, blobType: string): string {
  const mime = blobType.split(";")[0]?.trim() ?? "";
  const ext = EXT_BY_MIME[mime] ?? "bin";
  const base =
    (title || "media").replace(/[\\/:*?"<>|]/g, "_").trim() || "media";
  return /\.[a-z0-9]{2,5}$/i.test(base) ? base : `${base}.${ext}`;
}

async function saveBlobAsFile(
  blob: Blob,
  title: string,
): Promise<MediaDownloadResult> {
  const fileName = fileNameFor(title, blob.type);

  if (
    isTouchClassDevice() &&
    typeof navigator.share === "function" &&
    typeof navigator.canShare === "function"
  ) {
    try {
      const file = new File([blob], fileName, { type: blob.type });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file] });
        return "shared";
      }
    } catch (e) {
      // The user dismissing the share sheet is a completed save
      // flow, not an error; any other failure falls through to the
      // in-page anchor download below.
      if (e instanceof DOMException && e.name === "AbortError") {
        return "shared";
      }
    }
  }

  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    return "downloaded";
  } catch {
    return "failed";
  }
}

export async function downloadMediaFile(
  mediaUrl: string,
  title: string,
): Promise<MediaDownloadResult> {
  let blob: Blob;
  try {
    const res = await fetch(mediaUrl);
    if (!res.ok) return "failed";
    blob = await res.blob();
  } catch {
    return "failed";
  }
  return saveBlobAsFile(blob, title);
}

export function downloadTextFile(
  text: string,
  title: string,
): Promise<MediaDownloadResult> {
  return saveBlobAsFile(
    new Blob([text], { type: "text/plain;charset=utf-8" }),
    title,
  );
}

type DirectoryHandleLike = {
  name: string;
  getFileHandle: (
    name: string,
    opts?: { create?: boolean },
  ) => Promise<{
    createWritable: () => Promise<{
      write: (data: Blob) => Promise<void>;
      close: () => Promise<void>;
    }>;
  }>;
};

export type ExportBatchItem = {
  title: string;
  mediaUrl?: string | null;
  text?: string | null;
};

export type ExportBatchResult = {
  ok: number;
  skipped: number;
  cancelled: boolean;
  directoryName: string | null;
};

function uniqueFileName(fileName: string, usedLower: Set<string>): string {
  if (!usedLower.has(fileName.toLowerCase())) {
    usedLower.add(fileName.toLowerCase());
    return fileName;
  }
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : "";
  let idx = 1;
  while (usedLower.has(`${stem} (${idx})${ext}`.toLowerCase())) {
    idx += 1;
  }
  const candidate = `${stem} (${idx})${ext}`;
  usedLower.add(candidate.toLowerCase());
  return candidate;
}

export async function exportAssetsBatch(
  items: ExportBatchItem[],
): Promise<ExportBatchResult> {
  let dirHandle: DirectoryHandleLike | null = null;
  const picker =
    typeof window !== "undefined"
      ? (window as unknown as {
          showDirectoryPicker?: (opts?: {
            mode?: "read" | "readwrite";
          }) => Promise<DirectoryHandleLike>;
        }).showDirectoryPicker
      : undefined;

  if (typeof picker === "function") {
    try {
      dirHandle = await picker({ mode: "readwrite" });
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        return { ok: 0, skipped: 0, cancelled: true, directoryName: null };
      }
      // Fall back to standard browser downloads if picker is blocked (e.g. iframe).
      dirHandle = null;
    }
  }

  let ok = 0;
  let skipped = 0;
  const usedLower = new Set<string>();

  for (const item of items) {
    let blob: Blob | null = null;
    if (item.mediaUrl) {
      try {
        const res = await fetch(item.mediaUrl);
        if (res.ok) blob = await res.blob();
      } catch {
        blob = null;
      }
    } else if (item.text) {
      blob = new Blob([item.text], { type: "text/plain;charset=utf-8" });
    }

    if (!blob) {
      skipped += 1;
      continue;
    }

    if (dirHandle) {
      try {
        const fileName = uniqueFileName(
          fileNameFor(item.title, blob.type),
          usedLower,
        );
        const fh = await dirHandle.getFileHandle(fileName, { create: true });
        const writable = await fh.createWritable();
        await writable.write(blob);
        await writable.close();
        ok += 1;
        continue;
      } catch {
        skipped += 1;
        continue;
      }
    }

    const r = await saveBlobAsFile(blob, item.title);
    if (r === "downloaded" || r === "shared") ok += 1;
    else skipped += 1;
  }

  return {
    ok,
    skipped,
    cancelled: false,
    directoryName: dirHandle?.name ?? null,
  };
}

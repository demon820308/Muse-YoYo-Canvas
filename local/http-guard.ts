// Local HTTP safety helpers: CSRF/Host guard, safe percent-decoding, and Range file streaming.

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function extractHostname(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 0 ? trimmed.slice(1, end) : trimmed;
  }
  return trimmed.split(":")[0] ?? "";
}

/** Rejects cross-site browser writes and DNS-rebinding Host headers on local-only endpoints. */
export function isAllowedLocalWrite(
  req: Request,
  url: URL,
  configuredHost = "127.0.0.1",
): boolean {
  const hostHeader = req.headers.get("host");
  if (hostHeader) {
    const h = extractHostname(hostHeader);
    if (!LOCAL_HOSTS.has(h) && h !== configuredHost.toLowerCase()) {
      return false;
    }
  }
  const fetchSite = req.headers.get("sec-fetch-site")?.toLowerCase();
  if (fetchSite === "cross-site") return false;
  const origin = req.headers.get("origin");
  if (origin && origin !== "null") {
    try {
      const parsed = new URL(origin);
      const originHost = parsed.hostname.toLowerCase();
      const samePort = (parsed.port || "") === (url.port || "");
      const hostOk =
        LOCAL_HOSTS.has(originHost) || originHost === configuredHost.toLowerCase();
      if (!hostOk || !samePort) return false;
    } catch {
      return false;
    }
  } else if (origin === "null") {
    return false;
  }
  return true;
}

export function safeDecodeURIComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function serveFileWithRange(
  req: Request,
  filePath: string,
  contentType: string,
  extraHeaders?: Record<string, string>,
): Response {
  const file = Bun.file(filePath);
  const headers: Record<string, string> = {
    "content-type": contentType,
    "accept-ranges": "bytes",
    ...extraHeaders,
  };
  const range = req.headers.get("range");
  const rangeMatch = range?.match(/^bytes=(\d+)-(\d*)$/);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = rangeMatch[2] ? Number(rangeMatch[2]) : file.size - 1;
    if (start >= file.size || end < start) {
      return new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${file.size}` },
      });
    }
    const clampedEnd = Math.min(end, file.size - 1);
    headers["content-range"] = `bytes ${start}-${clampedEnd}/${file.size}`;
    headers["content-length"] = String(clampedEnd - start + 1);
    return new Response(file.slice(start, clampedEnd + 1), {
      status: 206,
      headers,
    });
  }
  headers["content-length"] = String(file.size);
  return new Response(file, { headers });
}

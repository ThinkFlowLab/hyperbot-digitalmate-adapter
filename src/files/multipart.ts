export interface ParsedMultipartFile {
  name: string;
  mediaType: string;
  bytes: Buffer;
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function isSafePathSegment(value: string): boolean {
  return SAFE_SEGMENT_RE.test(value) && value !== "." && value !== ".." && !value.includes("..");
}

export function sanitizeFilename(raw: string): string {
  const base = raw.replace(/^.*[/\\]/, "").trim();
  const cleaned = base.replace(/[\x00-\x1f\x7f]/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 255) : "upload.bin";
}

export function extractBoundary(contentType: string | undefined): string | null {
  if (!contentType) return null;
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) return null;
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = match?.[1] ?? match?.[2];
  return boundary && boundary.length > 0 ? boundary : null;
}

export function parseMultipartFile(body: Buffer, contentType: string | undefined): ParsedMultipartFile {
  const boundary = extractBoundary(contentType);
  if (!boundary) {
    throw new Error("Missing or invalid multipart/form-data boundary");
  }

  const delimiter = Buffer.from(`--${boundary}`, "utf8");
  const headerSep = Buffer.from("\r\n\r\n", "utf8");

  let pos = body.indexOf(delimiter);
  if (pos === -1) {
    throw new Error("Multipart boundary not found in body");
  }

  while (pos !== -1) {
    pos += delimiter.length;
    // Check closing "--"
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) {
      break;
    }
    // Skip CRLF after boundary
    if (body[pos] === 0x0d && body[pos + 1] === 0x0a) {
      pos += 2;
    }

    const nextBoundary = body.indexOf(delimiter, pos);
    if (nextBoundary === -1) break;

    const part = body.subarray(pos, nextBoundary);
    const sepIdx = part.indexOf(headerSep);
    if (sepIdx !== -1) {
      const headerStr = part.subarray(0, sepIdx).toString("utf8");
      // Trim trailing CRLF before next boundary
      let partEnd = part.length;
      if (partEnd >= 2 && part[partEnd - 2] === 0x0d && part[partEnd - 1] === 0x0a) {
        partEnd -= 2;
      }
      const dataBuf = Buffer.from(part.subarray(sepIdx + 4, partEnd));

      const dispMatch = headerStr.match(/content-disposition:[^\r\n]*/i);
      const disp = dispMatch?.[0] ?? "";
      const filenameMatch = disp.match(/filename="([^"]*)"/i) ?? disp.match(/filename=([^;\s]+)/i);
      const fieldNameMatch = disp.match(/name="([^"]*)"/i);

      if (filenameMatch || fieldNameMatch?.[1] === "file") {
        const ctMatch = headerStr.match(/content-type:\s*([^\r\n;]+)/i);
        const mediaType = ctMatch?.[1]?.trim() || "application/octet-stream";
        const name = sanitizeFilename(filenameMatch?.[1] ?? "upload.bin");
        return { name, mediaType, bytes: dataBuf };
      }
    }

    pos = nextBoundary;
  }

  throw new Error("No file part found in multipart/form-data payload");
}

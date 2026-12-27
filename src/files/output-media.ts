import { isUtf8 } from "node:buffer";
import type { OutputFile } from "../hyperbot/client.js";

const office = [
  ["docx","word/document.xml","wordprocessingml.document"],
  ["xlsx","xl/workbook.xml","spreadsheetml.sheet"],
  ["pptx","ppt/presentation.xml","presentationml.presentation"],
] as const;

// Native binary attachments use a generic download type. Only refine the
// mobile hint for matching file bytes. Never extract archives or run markup.
export function outputMedia({name,mediaType}:OutputFile, bytes:Buffer):string {
  const lower=name.toLowerCase();
  if (mediaType==="text/plain" || mediaType==="application/octet-stream") {
    if (/\.(csv|txt|md|markdown)$/.test(lower) && isUtf8(bytes) && !bytes.includes(0)) {
      if (lower.endsWith(".csv")) return "text/csv";
      return lower.endsWith(".txt") ? "text/plain" : "text/markdown";
    }
  }
  if (mediaType!=="application/octet-stream") return mediaType;
  if (lower.endsWith(".pdf") && /^%PDF-\d\.\d/.test(bytes.subarray(0,8).toString("latin1")) &&
      bytes.subarray(-1024).includes("%%EOF")) return "application/pdf";
  if (bytes.length>=22 && bytes.readUInt32LE(0)===0x04034b50 &&
      bytes.subarray(-65557).includes(Buffer.from([0x50,0x4b,5,6])) && bytes.includes("[Content_Types].xml")) {
    for(const [suffix,entry,type] of office) {
      if (lower.endsWith("."+suffix) && bytes.includes(entry)) return "application/vnd.openxmlformats-officedocument."+type;
    }
  }
  return mediaType;
}

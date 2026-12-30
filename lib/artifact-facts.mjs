// Artifact facts: which files a session delivered or created, as compact plain
// data that can live in a durable summary without the whole transcript.

import { extname } from "node:path";

/** Files created by tools that are considered deliverables. */
export const ARTIFACT_EXTENSIONS = new Set([
  "html", "htm", "svg", "pdf",
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp",
  "mp4", "webm", "mov",
  "csv", "xlsx", "xls", "docx", "doc", "pptx", "ppt",
]);

const KIND_BY_EXTENSION = {
  html: "html", htm: "html", svg: "svg", pdf: "pdf",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", avif: "image", bmp: "image",
  mp4: "video", webm: "video", mov: "video",
  csv: "sheet", xlsx: "sheet", xls: "sheet",
  docx: "doc", doc: "doc", pptx: "doc", ppt: "doc",
};

export function artifactExtension(file) {
  return extname(String(file ?? "")).slice(1).toLowerCase();
}

export function artifactKind(file) {
  return KIND_BY_EXTENSION[artifactExtension(file)] ?? "file";
}

export function isArtifactExtension(file) {
  return ARTIFACT_EXTENSIONS.has(artifactExtension(file));
}

const FACT_LIMIT = 200;

/**
 * The files a folded record delivered or created. Delivered files are kept as
 * declared; created files keep the extension filter the artifact page uses.
 * Each entry is plain JSON so it can be stored in the durable summary.
 */
export function artifactFacts(record, limit = FACT_LIMIT) {
  const out = [];
  for (const delivery of record?.deliverables ?? []) {
    if (!delivery || typeof delivery.path !== "string" || !delivery.path.trim()) continue;
    out.push({
      path: delivery.path.trim(),
      at: Number.isFinite(delivery.time) ? delivery.time : null,
      delivered: true,
      created: false,
      description: typeof delivery.description === "string" ? delivery.description : "",
    });
    if (out.length >= limit) return out;
  }
  for (const turn of record?.turns ?? []) {
    const at = Number.isFinite(turn.start) ? turn.start
      : Number.isFinite(turn.requests?.[0]?.time) ? turn.requests[0].time : null;
    for (const file of turn.files ?? []) {
      if (!isArtifactExtension(file)) continue;
      out.push({ path: file, at, delivered: false, created: true, description: "" });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

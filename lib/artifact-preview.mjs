// Read-only preview helpers for archive (.zip) and spreadsheet (.xlsx) deliverables.
//
// Uses only Node built-ins so the plugin never depends on packages installed in
// the DSH application bundle. Archives are NEVER extracted to disk: we read the
// central directory from the end of the file and, for small text-like entries,
// inflate only that single entry with strict size caps.

import { open } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";
import path from "node:path";

const EOCD_SIG = 0x06054b50;
const EOCD64_LOCATOR_SIG = 0x07064b50;
const EOCD64_SIG = 0x06064b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const ZIP64_EXTRA_ID = 0x0001;

const MAX_CENTRAL_DIR_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 5000;
export const MAX_ARCHIVE_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_XLSX_XML_BYTES = 24 * 1024 * 1024;

/** Parse a bounded uint64 from a buffer offset (archives we preview fit in safe integers). */
function readUInt64LE(buf, offset) {
  const value = buf.readBigUInt64LE(offset);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
}

async function readAt(handle, length, position) {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
}

function parseZip64Extra(extra, record) {
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const id = extra.readUInt16LE(offset);
    const size = extra.readUInt16LE(offset + 2);
    const start = offset + 4;
    const end = start + size;
    if (end > extra.length) break;
    if (id === ZIP64_EXTRA_ID) {
      let cursor = start;
      const next64 = () => { if (cursor + 8 > end) return 0; const v = readUInt64LE(extra, cursor); cursor += 8; return v; };
      if (record.size === 0xffffffff) record.size = next64();
      if (record.compressedSize === 0xffffffff) record.compressedSize = next64();
      if (record.localOffset === 0xffffffff) record.localOffset = next64();
      break;
    }
    offset = end;
  }
}

/** Read the central directory records of a zip file without loading the whole archive. */
async function readCentralDirectory(filePath) {
  const handle = await open(filePath, "r");
  try {
    const { size: fileSize } = await handle.stat();
    if (fileSize < 22) throw new Error("不是有效的 ZIP 压缩包");
    const tailLength = Math.min(fileSize, 22 + 65535);
    const tailStart = fileSize - tailLength;
    const tail = await readAt(handle, tailLength, tailStart);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("找不到 ZIP 目录结构（文件可能损坏或尚未写完）");

    let totalEntries = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);

    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locatorPos = eocd - 20;
      if (locatorPos >= 0 && tail.readUInt32LE(locatorPos) === EOCD64_LOCATOR_SIG) {
        const eocd64Offset = readUInt64LE(tail, locatorPos + 8);
        const head = await readAt(handle, 56, eocd64Offset);
        if (head.length >= 56 && head.readUInt32LE(0) === EOCD64_SIG) {
          totalEntries = readUInt64LE(head, 32);
          cdSize = readUInt64LE(head, 40);
          cdOffset = readUInt64LE(head, 48);
        }
      }
    }
    if (cdSize > MAX_CENTRAL_DIR_BYTES || cdOffset + cdSize > fileSize) throw new Error("压缩包目录过大或位置无效");

    const cd = await readAt(handle, cdSize, cdOffset);
    const records = [];
    let cursor = 0;
    let totalCount = 0;
    while (cursor + 46 <= cd.length) {
      if (cd.readUInt32LE(cursor) !== CENTRAL_SIG) break;
      const method = cd.readUInt16LE(cursor + 10);
      const record = {
        compressedSize: cd.readUInt32LE(cursor + 20),
        size: cd.readUInt32LE(cursor + 24),
        method,
        nameLen: cd.readUInt16LE(cursor + 28),
        extraLen: cd.readUInt16LE(cursor + 30),
        commentLen: cd.readUInt16LE(cursor + 32),
        localOffset: cd.readUInt32LE(cursor + 42),
      };
      const nameStart = cursor + 46;
      if (nameStart + record.nameLen > cd.length) break;
      const extraEnd = Math.min(cd.length, nameStart + record.nameLen + record.extraLen);
      record.name = cd.subarray(nameStart, nameStart + record.nameLen).toString("utf8");
      if (record.size === 0xffffffff || record.compressedSize === 0xffffffff || record.localOffset === 0xffffffff) {
        parseZip64Extra(cd.subarray(nameStart + record.nameLen, extraEnd), record);
      }
      record.isDir = record.name.endsWith("/");
      totalCount += 1;
      const nextCursor = extraEnd + record.commentLen;
      if (records.length < MAX_ENTRIES) {
        delete record.nameLen; delete record.extraLen; delete record.commentLen;
        records.push(record);
      }
      cursor = nextCursor;
    }
    return { records, totalCount };
  } finally {
    await handle.close();
  }
}

async function readRecordBytes(filePath, record, maxBytes) {
  if (record.size > maxBytes || record.compressedSize > maxBytes * 2) {
    throw new Error("该文件体积过大，无法在页内预览，请解压后查看");
  }
  const handle = await open(filePath, "r");
  try {
    const local = await readAt(handle, 30, record.localOffset);
    if (local.length < 30 || local.readUInt32LE(0) !== LOCAL_SIG) throw new Error("压缩包内条目位置无效");
    const nameLen = local.readUInt16LE(26);
    const extraLen = local.readUInt16LE(28);
    const dataOffset = record.localOffset + 30 + nameLen + extraLen;
    const compressed = await readAt(handle, record.compressedSize, dataOffset);
    if (compressed.length !== record.compressedSize) throw new Error("读取压缩包内容不完整");
    if (record.method === 0) return compressed;
    if (record.method === 8) return inflateRawSync(compressed, { maxOutputLength: maxBytes });
    throw new Error("该压缩包使用了不支持的压缩算法");
  } finally {
    await handle.close();
  }
}

const TEXT_LIKE_ENTRY = /\.(?:txt|md|markdown|csv|tsv|json|jsonl|log|html?|xml|css|js|mjs|cjs|ts|tsx|jsx|py|sh|bash|yml|yaml|toml|ini|cfg|conf|tex|r|sql|env|gitignore)$/i;

const TEXT_LIKE_BASENAME = /(?:^|\/)(?:README(?:\.[^/]*)?|LICEN[CS]E(?:\.[^/]*)?|NOTICE(?:\.[^/]*)?|Makefile|Dockerfile|SHA256SUMS|SHA512SUMS|MD5SUMS|CITATION(?:\.cff)?|VERSION)$/i;
export function isTextLikeEntryName(name) {
  const value = String(name || "");
  return TEXT_LIKE_ENTRY.test(value) || TEXT_LIKE_BASENAME.test(value);
}

function publicEntry(entry) {
  return { name: entry.name, size: entry.size, isDir: entry.isDir, textLike: !entry.isDir && isTextLikeEntryName(entry.name) };
}

/** List a ZIP archive's entries (no extraction). */
export async function previewZipArchive(filePath) {
  const { records, totalCount } = await readCentralDirectory(filePath);
  const files = records.filter(entry => !entry.isDir);
  const totalBytes = files.reduce((sum, entry) => sum + (entry.size || 0), 0);
  const entries = records.slice(0, MAX_ENTRIES).map(publicEntry);
  return {
    ok: true,
    kind: "zip",
    entries,
    totalEntries: totalCount,
    totalFiles: files.length,
    totalBytes,
    truncated: totalCount > entries.length,
  };
}

/** Read one text-like entry inside a ZIP archive (exact name match against central directory). */
export async function readZipEntryText(filePath, entryName) {
  if (typeof entryName !== "string" || !entryName || entryName.length > 4096) throw new Error("无效的包内文件路径");
  const { records } = await readCentralDirectory(filePath);
  const record = records.find(entry => !entry.isDir && entry.name === entryName);
  if (!record) throw new Error("压缩包内没有找到该文件");
  if (!isTextLikeEntryName(record.name)) throw new Error("包内该文件不是文本格式，无法直接预览");
  const bytes = await readRecordBytes(filePath, record, MAX_ARCHIVE_ENTRY_BYTES);
  return { ok: true, name: record.name, size: record.size, text: bytes.toString("utf8") };
}

function decodeXmlEntities(value) {
  return String(value || "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => { try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ""; } })
    .replace(/&#(\d+);/g, (_, num) => { try { return String.fromCodePoint(Number(num)); } catch { return ""; } })
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function tagAttr(attrs, name) {
  const re = new RegExp(`(?:^|\\s)${name.replace(":", "\\:")}\\s*=\\s*"([^"]*)"|(?:^|\\s)${name.replace(":", "\\:")}\\s*=\\s*'([^']*)'`);
  const match = re.exec(attrs);
  return match ? decodeXmlEntities(match[1] ?? match[2] ?? "") : "";
}

function columnIndexFromRef(ref) {
  const match = /^([A-Za-z]+)/.exec(String(ref || ""));
  if (!match) return 0;
  let value = 0;
  for (const ch of match[1].toUpperCase()) value = value * 26 + (ch.charCodeAt(0) - 64);
  return Math.max(0, value - 1);
}

const MAX_SHEETS = 5;
const MAX_XLSX_ROWS = 40;
const MAX_XLSX_COLS = 16;

/** Render preview rows of the first sheets of an .xlsx workbook (read-only). */
export async function previewXlsxWorkbook(filePath) {
  const { records } = await readCentralDirectory(filePath);
  const byName = new Map(records.filter(r => !r.isDir).map(r => [r.name, r]));
  const readXml = async (name, cap = MAX_XLSX_XML_BYTES) => {
    const record = byName.get(name);
    if (!record) return "";
    return (await readRecordBytes(filePath, record, cap)).toString("utf8");
  };

  // Shared strings table.
  const shared = [];
  const sharedXml = await readXml("xl/sharedStrings.xml").catch(() => "");
  if (sharedXml) {
    for (const si of sharedXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) || []) {
      const parts = [];
      for (const t of si.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) parts.push(decodeXmlEntities(t[1]));
      shared.push(parts.join(""));
    }
  }

  // Relationship id -> worksheet path.
  const relTargets = new Map();
  const relsXml = await readXml("xl/_rels/workbook.xml.rels").catch(() => "");
  for (const rel of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
    const attrs = rel[0];
    const id = tagAttr(attrs, "Id");
    let target = tagAttr(attrs, "Target");
    if (!id || !target) continue;
    if (target.startsWith("/")) target = target.slice(1);
    else target = path.posix.normalize(path.posix.join("xl", target));
    relTargets.set(id, target);
  }

  const workbookXml = await readXml("xl/workbook.xml");
  const sheetDefs = [];
  for (const sheet of workbookXml.match(/<sheet\b[^>]*>/g) || []) {
    const attrs = sheet;
    const name = tagAttr(attrs, "name") || `Sheet${sheetDefs.length + 1}`;
    const rid = tagAttr(attrs, "r:id");
    const sheetId = tagAttr(attrs, "sheetId") || String(sheetDefs.length + 1);
    const target = (rid && relTargets.get(rid)) || `xl/worksheets/sheet${sheetId}.xml`;
    sheetDefs.push({ name, target });
  }
  if (!sheetDefs.length) {
    for (const entry of byName.keys()) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/.test(entry)) sheetDefs.push({ name: path.posix.basename(entry, ".xml"), target: entry });
    }
  }

  const sheets = [];
  for (const def of sheetDefs.slice(0, MAX_SHEETS)) {
    const xml = await readXml(def.target).catch(() => "");
    if (!xml) continue;
    const rows = [];
    let totalRows = 0;
    let truncated = false;
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      let maxCol = -1;
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cellMatch[1] || "";
        const body = cellMatch[2] || "";
        const ref = tagAttr(attrs, "r");
        const type = tagAttr(attrs, "t");
        const col = ref ? columnIndexFromRef(ref) : maxCol + 1;
        if (col >= MAX_XLSX_COLS) continue;
        let value = "";
        if (type === "inlineStr") {
          const parts = [];
          for (const t of body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) parts.push(decodeXmlEntities(t[1]));
          value = parts.join("");
        } else {
          const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body);
          const raw = v ? decodeXmlEntities(v[1]) : "";
          if (type === "s") value = shared[Number(raw)] ?? "";
          else if (type === "b") value = raw === "1" ? "TRUE" : raw === "0" ? "FALSE" : raw;
          else value = raw;
        }
        cells[col] = value;
        if (col > maxCol) maxCol = col;
      }
      const hasValue = cells.some(v => String(v ?? "").trim() !== "");
      if (!hasValue) continue;
      totalRows += 1;
      if (rows.length >= MAX_XLSX_ROWS) { truncated = true; continue; }
      const row = [];
      for (let c = 0; c <= maxCol; c++) row.push(cells[c] ?? "");
      rows.push(row);
    }
    if (totalRows > rows.length) truncated = true;
    sheets.push({ name: def.name, rows, totalRows, truncated });
  }
  return { ok: true, kind: "xlsx", sheets };
}

/** Dispatch archive/workbook preview by extension. */
export async function previewArchiveOrSheet(filePath, ext) {
  const extension = String(ext || "").toLowerCase();
  if (extension === "zip") return previewZipArchive(filePath);
  if (extension === "xlsx") return previewXlsxWorkbook(filePath);
  return { ok: false, reason: "unsupported-archive" };
}

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { previewZipArchive, readZipEntryText, previewXlsxWorkbook, previewArchiveOrSheet, isTextLikeEntryName } from "../lib/artifact-preview.mjs";

/** Build a minimal valid ZIP (local headers + central directory + EOCD) with deflate entries. */
function buildZip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const raw = Buffer.from(file.content, "utf8");
    const compressed = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, name]));
    offset += local.length + name.length + compressed.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuf, eocd]);
}

test("zip archive listing and single-entry text reading work without extracting to disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "focusing-zip-preview-"));
  try {
    const zipPath = join(dir, "handoff.zip");
    const buf = buildZip([
      { name: "README.md", content: "# 交接说明\n\n这是说明文档。" },
      { name: "data/result.csv", content: "name,score\nalpha,95\n" },
      { name: "bin/model.bin", content: "\u0000\u0001\u0002binary" },
      { name: "empty-dir/", content: "" },
    ]);
    writeFileSync(zipPath, buf);

    const listing = await previewZipArchive(zipPath);
    assert.equal(listing.ok, true);
    assert.equal(listing.kind, "zip");
    assert.equal(listing.totalEntries, 4);
    assert.equal(listing.totalFiles, 3, "directory entries are not counted as files");
    assert.equal(listing.truncated, false);
    const readme = listing.entries.find(e => e.name === "README.md");
    assert.equal(readme.textLike, true);
    const bin = listing.entries.find(e => e.name === "bin/model.bin");
    assert.equal(bin.textLike, false);

    const read = await readZipEntryText(zipPath, "data/result.csv");
    assert.equal(read.text, "name,score\nalpha,95\n");

    await assert.rejects(() => readZipEntryText(zipPath, "../outside.txt"), /没有找到/);
    await assert.rejects(() => readZipEntryText(zipPath, "bin/model.bin"), /不是文本格式/);
    assert.equal(isTextLikeEntryName("notes.txt"), true);
    assert.equal(isTextLikeEntryName("archive.zip"), false);

    if (process.platform === "darwin") {
      // Cross-check against the OS unzip tool's own archive output.
      const osZip = join(dir, "os-made.zip");
      writeFileSync(join(dir, "外部文件.txt"), "系统压缩生成\n第二行");
      execFileSync("/usr/bin/zip", ["-q", osZip, "外部文件.txt"], { cwd: dir });
      const osRead = await readZipEntryText(osZip, "外部文件.txt");
      assert.equal(osRead.text, "系统压缩生成\n第二行");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("xlsx workbook preview resolves shared strings, inline strings and sparse cell coordinates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "focusing-xlsx-preview-"));
  try {
    const xlsxPath = join(dir, "scores.xlsx");
    writeFileSync(xlsxPath, buildZip([
      { name: "[Content_Types].xml", content: "<Types/>" },
      { name: "xl/workbook.xml", content: '<workbook><sheets><sheet name="评分表" sheetId="1" r:id="rId1"/></sheets></workbook>' },
      { name: "xl/_rels/workbook.xml.rels", content: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' },
      { name: "xl/sharedStrings.xml", content: '<sst><si><t>姓名</t></si><si><r><t>分</t></r><r><t>数</t></r></si></sst>' },
      {
        name: "xl/worksheets/sheet1.xml",
        content: '<worksheet><dimension ref="A1:C3"/><sheetData>'
          + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>'
          + '<row r="2"><c r="A2" t="inlineStr"><is><t>张三 &amp; 李四</t></is></c><c r="C2"><v>98.5</v></c></row>'
          + '</sheetData></worksheet>',
      },
    ]));

    const result = await previewXlsxWorkbook(xlsxPath);
    assert.equal(result.ok, true);
    assert.equal(result.sheets.length, 1);
    assert.equal(result.sheets[0].name, "评分表");
    assert.deepEqual(result.sheets[0].rows[0], ["姓名", "", "分数"]);
    assert.deepEqual(result.sheets[0].rows[1], ["张三 & 李四", "", "98.5"]);
    assert.equal(result.sheets[0].totalRows, 2);

    const dispatched = await previewArchiveOrSheet(xlsxPath, "xlsx");
    assert.equal(dispatched.kind, "xlsx");
    const unsupported = await previewArchiveOrSheet(xlsxPath, "tar");
    assert.equal(unsupported.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDocument } from "../src/parse.js";
import { chunkBlocks } from "../src/chunk.js";
import { makePdf } from "./helpers.js";

test("PDF tables are kept as tables with their header row", async () => {
  const pdf = await makePdf((doc) => {
    doc.fontSize(12).text("Fees and charges apply as listed below. Please read carefully before signing.", 50, 60);
    const rows = [["Plan", "Monthly fee", "Late fee"], ["Basic", "$10", "$5"], ["Pro", "$25", "$3"], ["Enterprise", "$99", "$1"]];
    rows.forEach((r, i) => r.forEach((c, j) => doc.text(c, 50 + j * 150, 140 + i * 22, { lineBreak: false })));
    doc.text("Notes follow the table and are plain prose.", 50, 300);
  });
  const parsed = await parseDocument("fees.pdf", pdf);
  const table = parsed.blocks.find((b) => b.kind === "table");
  assert.ok(table && table.kind === "table", "expected a table block");
  assert.deepEqual(table.rows[0], ["Plan", "Monthly fee", "Late fee"]);
  assert.deepEqual(table.rows[2], ["Pro", "$25", "$3"]);
  const texts = parsed.blocks.filter((b) => b.kind === "text").map((b: any) => b.text);
  assert.ok(texts.some((t) => t.includes("Fees and charges")));
  assert.ok(texts.some((t) => t.includes("Notes follow")));
  const chunks = chunkBlocks(parsed.blocks);
  const tc = chunks.find((c) => c.text.includes("| Pro |"))!;
  assert.match(tc.text, /\| Plan \| Monthly fee \| Late fee \|/);
});

test("long tables split by rows repeat the header in every chunk", () => {
  const rows = [["Item", "Cost"], ...Array.from({ length: 120 }, (_, i) => [`Thing number ${i}`, `$${i * 3}`])];
  const chunks = chunkBlocks([{ kind: "table", page: 1, rows }]);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.text.startsWith("| Item | Cost |"));
});

test("scanned / empty / fake PDFs fail with a clear message", async () => {
  const blank = await makePdf((d) => d.addPage());
  await assert.rejects(parseDocument("scan.pdf", blank), /No text found/);
  await assert.rejects(parseDocument("x.pdf", Buffer.from("not a pdf")), /not a valid PDF/);
  await assert.rejects(parseDocument("x.exe", Buffer.from("MZ")), /Unsupported/);
});

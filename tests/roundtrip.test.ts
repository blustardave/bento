/* Open a CSV, save it straight back, and compare bytes (AUDIT.md T1).
 *
 * openAndSave() copies what App.load() and App.saveCsvInPlace() do in src/app.ts.
 * Those live inside the App class and can't be built in a test yet, so keep this
 * copy in step with them until they are pulled out into their own module.
 */
import { CsvParser, sniffDelimiter, sniffLineEnding, looksLikeHeader } from "../src/csv";
import { decodeBytes, encodeText } from "../src/encoding";
import { Doc, Book } from "../src/doc";
import { parseNum } from "../src/util";
import { eq, knownBug, done } from "./assert";

function openAndSave(bytes: Uint8Array, name = "f.csv") {
  const book = new Book(name, "/x/" + name);
  const doc = new Doc(name, "/x/" + name, book);
  book.sheets.push(doc);
  const dec = decodeBytes(bytes);
  doc.encoding = dec.encoding;
  doc.bom = dec.bom;
  const text = dec.text;
  doc.delim = sniffDelimiter(text, name);
  doc.eol = sniffLineEnding(text);
  doc.trailingNewline = text.length === 0 || text.endsWith("\n") || text.endsWith("\r");
  const p = new CsvParser(text, doc.delim);
  while (!p.step(40)) { /* parse in steps, as the app does */ }
  doc.load(p.rows);
  doc.frozenRows = looksLikeHeader(p.rows, (s) => !Number.isNaN(parseNum(s))) ? 1 : 0;
  const out = encodeText(doc.toText(doc.saveFormulasAs !== "formulas"), doc.encoding, doc.bom);
  return { out, doc };
}

const te = new TextEncoder();
const td = new TextDecoder();
const bytes = (a: number[]) => new Uint8Array(a);

/* ---- Text that must come back exactly as it went in. ---- */
const exact: [string, string][] = [
  ["LF", "a,b\n1,2\n"],
  ["CRLF", "a,b\r\n1,2\r\n"],
  ["no trailing newline", "a,b\n1,2"],
  ["trailing empty column", "a,b,\n1,2,\n"],
  ["leading zeros", "id,zip\n007,02134\n"],
  ["decimals", "x\n0.10\n1.50\n"],
  ["scientific", "x\n1e5\n1E-3\n"],
  ["big integer", "x\n12345678901234567890\n"],
  ["thousands separator", "x\n\"1,234\"\n"],
  ["percent", "x\n45%\n"],
  ["currency", "x\n\"$1,200.00\"\n"],
  ["ISO date", "d\n2024-01-05\n"],
  ["US date", "d\n1/5/2024\n"],
  ["booleans", "b\nTRUE\nfalse\n"],
  ["plus and minus", "x\n+44 20\n-0\n"],
  ["blank lines", "a\n\n\nb\n"],
  ["trailing blank rows", "a\nb\n\n\n"],
  ["spaces kept", "x\n 12 \n"],
  ["semicolon", "a;b\n1,5;2\n"],
  ["tab", "a\tb\n1\t2\n"],
  ["embedded newline", "a,b\n\"x\ny\",2\n"],
  ["empty file", ""],
  ["only a newline", "\n"],
  ["accents and euro", "név,ár\nÉva,€5\n"],
  ["error-looking text", "x\n#N/A\n#REF!\n"],
  ["long decimals", "x\n0.1234567890123456789\n"],
  ["fraction", "x\n1/2\n"],
  ["time", "t\n12:30\n"],
  ["negative in brackets", "x\n(100)\n"],
];
for (const [name, s] of exact) eq(td.decode(openAndSave(te.encode(s)).out), s, `round trip: ${name}`);

/* ---- Text starting with "=" that was never a formula (D1). ---- */
{
  const s = "x\n=1+1\n";
  knownBug("D1", td.decode(openAndSave(te.encode(s)).out), s, "\"=1+1\" text in a CSV is saved back unchanged");
  const t = "x\n=AB12\n";
  knownBug("D1", td.decode(openAndSave(te.encode(t)).out), t, "\"=AB12\" text in a CSV is saved back unchanged");
  const u = "x\n=== Totals ===\n";
  eq(td.decode(openAndSave(te.encode(u)).out), u, "\"=== Totals ===\" text is saved back unchanged");
}

/* ---- Smaller layout changes on save (D10). ---- */
{
  const cr = "a,b\r1,2\r";
  knownBug("D10", td.decode(openAndSave(te.encode(cr)).out), cr, "CR-only line endings are kept");
  const ragged = "a,b,c\n1\n2,3\n";
  knownBug("D10", td.decode(openAndSave(te.encode(ragged)).out), ragged, "short rows are not padded with delimiters");
  const blank = "a,b\n\n1,2\n";
  knownBug("D10", td.decode(openAndSave(te.encode(blank)).out), blank, "a blank line stays blank");
}

/* ---- Encodings: bytes must come back byte for byte. ---- */
const encoded: [string, Uint8Array][] = [
  ["UTF-16LE with BOM", encodeText("a,b\n€,😀\n", "utf-16le", true)],
  ["UTF-16BE with BOM", encodeText("a,b\n€,😀\n", "utf-16be", true)],
  ["UTF-8 with BOM", encodeText("a,b\né,2\n", "utf-8", true)],
  ["Windows-1252", encodeText("a,b\ncafé,€\n", "windows-1252", false)],
];
for (const [name, b] of encoded) eq(openAndSave(b).out, b, `bytes round trip: ${name}`);

/* ---- Windows-1252 bytes with no character assigned (C2). ---- */
{
  const b = bytes([0x61, 0x2c, 0x81, 0x8d, 0x0a]); // "a," then two unassigned bytes
  const { out, doc } = openAndSave(b);
  eq(doc.encoding, "windows-1252", "unassigned 1252 bytes decode as Windows-1252");
  knownBug("C2", out, b, "unassigned 1252 bytes (0x81, 0x8D) survive a save");
  const all = bytes([0x41, 0x2c, 0x81, 0x8d, 0x8f, 0x90, 0x9d, 0x0a]);
  knownBug("C2", openAndSave(all).out, all, "all five unassigned 1252 bytes survive a save");
}

done("ROUNDTRIP");

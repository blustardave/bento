/* Open a CSV, save it straight back, and compare bytes (AUDIT.md T1).
 *
 * openAndSave() copies what App.load() and App.saveCsvInPlace() do in src/app.ts.
 * Those live inside the App class and can't be built in a test yet, so keep this
 * copy in step with them until they are pulled out into their own module.
 */
import { CsvParser, sniffDelimiter, sniffLineEnding, looksLikeHeader } from "../src/csv";
import { decodeBytes, encodeText, unencodable } from "../src/encoding";
import { Doc, Book } from "../src/doc";
import { parseNum } from "../src/util";
import { eq, done } from "./assert";

function openAndSave(bytes: Uint8Array, name = "f.csv", edit?: (doc: Doc) => void) {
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
  doc.csvLoaded();
  doc.frozenRows = looksLikeHeader(p.rows, (s) => !Number.isNaN(parseNum(s))) ? 1 : 0;
  edit?.(doc);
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
  eq(td.decode(openAndSave(te.encode(s)).out), s, "\"=1+1\" text in a CSV is saved back unchanged");
  const t = "x\n=AB12\n";
  eq(td.decode(openAndSave(te.encode(t)).out), t, "\"=AB12\" text in a CSV is saved back unchanged");
  const u = "x\n=== Totals ===\n";
  eq(td.decode(openAndSave(te.encode(u)).out), u, "\"=== Totals ===\" text is saved back unchanged");
  for (const f of ["x\n=TODAY()\n", "x\n=RAND()\n", "x\n=Foo()\n", "a,b\n1,=A2*2\n"]) {
    eq(td.decode(openAndSave(te.encode(f)).out), f, `formula text from the file is saved as written: ${JSON.stringify(f)}`);
  }
  const typed = openAndSave(te.encode("a,b\n1,2\n"), "f.csv", (d) => d.setCells([{ r: 1, c: 2, v: "=A2+B2" }, { r: 1, c: 3, v: "=Foo(1)" }]));
  eq(typed.doc.saveFormulasAs, null, "a CSV with no formulas of its own hasn't decided how to save typed ones");
  eq(td.decode(typed.out), "a,b,,\n1,2,3,=Foo(1)\n", "saving results: a working formula gives its result, an error keeps the formula text");
}

/* ---- Smaller layout changes on save (D10). ---- */
{
  const cr = "a,b\r1,2\r";
  eq(td.decode(openAndSave(te.encode(cr)).out), cr, "CR-only line endings are kept");
  const ragged = "a,b,c\n1\n2,3\n";
  eq(td.decode(openAndSave(te.encode(ragged)).out), ragged, "short rows are not padded with delimiters");
  const blank = "a,b\n\n1,2\n";
  eq(td.decode(openAndSave(te.encode(blank)).out), blank, "a blank line stays blank");

  const edited = (s: string, edit: (d: Doc) => void) => td.decode(openAndSave(te.encode(s), "f.csv", edit).out);
  eq(edited("a,b,c\n1\n", (d) => d.setCells([{ r: 1, c: 2, v: "z" }])), "a,b,c\n1,,z\n", "typing past the end of a short row lengthens it");
  eq(edited("a,b,c\n1\n", (d) => d.setCells([{ r: 2, c: 0, v: "new" }])), "a,b,c\n1\nnew,,\n", "a new row is written at full width");
  eq(edited("a,b,c\n1\n", (d) => d.insertCols(0, 1)), ",a,b,c\n,1\n", "inserting a column keeps a short row short");
  eq(edited("a,b,c\n1\n", (d) => d.sortBy(0, true)), "a,b,c\n1\n", "short rows stay short after sorting");
}

/* ---- Encodings: bytes must come back byte for byte. ---- */
const encoded: [string, Uint8Array][] = [
  ["UTF-16LE with BOM", encodeText("a,b\n€,😀\n", "utf-16le", true)],
  ["UTF-16BE with BOM", encodeText("a,b\n€,😀\n", "utf-16be", true)],
  ["UTF-8 with BOM", encodeText("a,b\né,2\n", "utf-8", true)],
  ["Windows-1252", encodeText("a,b\ncafé,€\n", "windows-1252", false)],
  ["UTF-16LE without BOM", encodeText("a,b\nné,€\n", "utf-16le", false)],
  ["UTF-16BE without BOM", encodeText("a,b\nné,€\n", "utf-16be", false)],
];
for (const [name, b] of encoded) eq(openAndSave(b).out, b, `bytes round trip: ${name}`);
eq(decodeBytes(encodeText("id,name\n1,x\n", "utf-16le", false)).encoding, "utf-16le", "UTF-16LE without a BOM is detected");
eq(decodeBytes(te.encode("a\u0000b,c\nplain,text\n")).encoding, "utf-8", "a stray zero byte doesn't make UTF-8 look like UTF-16");

/* ---- Windows-1252 bytes with no character assigned (C2). ---- */
{
  const b = bytes([0x61, 0x2c, 0x81, 0x8d, 0x0a]); // "a," then two unassigned bytes
  const { out, doc } = openAndSave(b);
  eq(doc.encoding, "windows-1252", "unassigned 1252 bytes decode as Windows-1252");
  eq(out, b, "unassigned 1252 bytes (0x81, 0x8D) survive a save");
  const all = bytes([0x41, 0x2c, 0x81, 0x8d, 0x8f, 0x90, 0x9d, 0x0a]);
  eq(openAndSave(all).out, all, "all five unassigned 1252 bytes survive a save");
  const every = bytes(Array.from({ length: 256 }, (_, i) => i));
  eq(encodeText(decodeBytes(every).text, "windows-1252", false), every, "every byte value survives Windows-1252 decode and encode");
}

/* ---- Characters an encoding can't hold are found before saving (D10). ---- */
eq(unencodable("café € ok", "windows-1252"), [], "everything in Windows-1252 can be saved");
eq(unencodable("ok ✓ 日本 😀 ✓", "windows-1252"), ["✓", "日", "本", "😀"], "characters 1252 can't hold, each once, emoji kept whole");
eq(unencodable("ok ✓ 日本 😀", "utf-8"), [], "UTF-8 can save anything");

done("ROUNDTRIP");

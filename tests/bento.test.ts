/* .bento files: everything saved comes back (AUDIT.md T4, C1, D10). */
import { Doc, Book } from "../src/doc";
import { encodeBento, decodeBento, sheetToData } from "../src/bento";
import { CsvParser, sniffDelimiter, sniffLineEnding } from "../src/csv";
import { eq, ok, done } from "./assert";

async function gz(obj: unknown): Promise<Uint8Array> {
  const stream = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function emptyBook() {
  const book = new Book("t.bento", "/t.bento");
  const first = new Doc("t.bento", "/t.bento", book);
  book.sheets.push(first);
  return book;
}
const makeSheet = (book: Book) => (name: string) => { const d = new Doc(name, null, book); d.sheetName = name; return d; };

async function roundTrip(book: Book): Promise<Book> {
  const back = emptyBook();
  await decodeBento(await encodeBento(book), back, makeSheet(back));
  return back;
}

async function rejects(p: Promise<unknown>): Promise<string | null> {
  try { await p; return null; } catch (e) { return e instanceof Error ? e.message : String(e); }
}

(async () => {
  /* ---- A book with every field filled in. ---- */
  const book = new Book("t.bento", "/t.bento");
  const a = new Doc("t.bento", "/t.bento", book);
  a.sheetName = "Data";
  book.sheets.push(a);
  a.load([["h1", "h2", "h3"], ["1", "2", "=A2+B2"], ["x", "y", "z"], ["", "", ""], ["", "", ""]]);
  a.tabColor = "@red";
  a.protected = true;
  a.format([{ r: 1, c: 0 }, { r: 2, c: 1 }], (s) => ({ ...s, b: true, color: "@blue" }));
  a.widths.set(1, 150);
  a.hidden.add(2);
  a.frozenRows = 1;
  a.frozenCols = 1;
  a.gridRows = 500;
  a.gridCols = 40;
  a.merges = [{ r0: 2, c0: 0, r1: 2, c1: 1 }];
  a.delim = ";";
  a.eol = "\n";
  a.encoding = "windows-1252";
  a.bom = false;
  a.setRowMeta([[1, 44]], [2]);
  a.objects = [
    { kind: "shape", id: "o1", r: 1, c: 1, dx: 3, dy: 4, w: 100, h: 50, shape: "round", fill: "@green", text: "hi" },
    { kind: "chart", id: "o2", r: 0, c: 3, dx: 0, dy: 0, w: 300, h: 200, chart: "line", range: "A1:B3", title: "T" },
  ] as unknown as typeof a.objects;
  const b = new Doc("t.bento", "/t.bento", book);
  b.sheetName = "Other";
  b.load([["=Data!A2*2"], ["9"], ["3"]]);
  book.sheets.push(b);
  b.setFilter(0, new Set(["9"]));
  book.names.set("TOTAL", { name: "Total", ref: "Data!$A$2:$B$2" });
  book.current = 1;

  const before = book.sheets.map(sheetToData);
  const back = await roundTrip(book);
  eq(back.sheets.map(sheetToData), before, "every saved field comes back");
  eq(back.current, 1, "the active sheet comes back");
  eq([...back.names.values()], [...book.names.values()], "named ranges come back");
  eq(back.sheets[1].display(0, 0), "2", "cross-sheet formulas work after opening");
  eq([back.sheets[0].tabColor, back.sheets[0].protected], ["@red", true], "tab colour and protection come back");
  eq(back.sheets[0].rowMeta(), a.rowMeta(), "row heights and hidden rows inside the data come back");

  /* ---- Row heights and hidden flags on empty rows past the data (D10). ---- */
  {
    const bk = emptyBook();
    const d = bk.sheets[0];
    d.load([["a"], ["b"], [""], [""]]);
    d.setRowMeta([[3, 60]], [2]);
    const r = await roundTrip(bk);
    eq(r.sheets[0].rowMeta(), d.rowMeta(), "row height and hidden flag on trailing empty rows come back");
  }

  /* ---- Wider than Excel's 16,384 columns: nothing is cut off (C1). ---- */
  {
    const bk = emptyBook();
    const d = bk.sheets[0];
    const wide = Array.from({ length: 16_385 }, (_, i) => String(i));
    d.load([wide]);
    const r = await roundTrip(bk);
    eq(r.sheets[0].rows[0]?.length, 16_385, "a 16,385-column sheet keeps every column");
  }

  /* ---- A CSV kept as a recovery copy saves back exactly as it was (D10). ---- */
  for (const text of ["x\n=1+1\n=AB12\n", "a,b\n1,2\n\n\n", "a,b,\n1,2,\n", "a,b\n1,2", "a,b,c\n1\n\n2,3\n", "a;b\r1;2\r", "x\n\n"]) {
    const bk = emptyBook();
    const d = bk.sheets[0];
    d.delim = sniffDelimiter(text, "f.csv");
    d.eol = sniffLineEnding(text);
    d.trailingNewline = text.length === 0 || text.endsWith("\n") || text.endsWith("\r");
    const p = new CsvParser(text, d.delim);
    while (!p.step(40)) { /* parse */ }
    d.load(p.rows);
    d.csvLoaded();
    eq(d.toText(false), text, `CSV saves back unchanged before recovery: ${JSON.stringify(text)}`);
    const r = await roundTrip(bk);
    eq(r.sheets[0].toText(false), text, `CSV saves back unchanged after recovery: ${JSON.stringify(text)}`);
  }

  /* ---- More rows than Excel allows: nothing is cut off (C1). ---- */
  {
    const bk = emptyBook();
    bk.sheets[0].load(Array.from({ length: 1_100_001 }, (_, i) => [String(i)]));
    const r = await roundTrip(bk);
    eq([r.sheets[0].rows.length, r.sheets[0].rows[1_100_000][0]], [1_100_001, "1100000"], "a 1,100,001-row sheet keeps every row");
  }

  /* ---- Too big to hold: refused, not cut short. ---- */
  {
    const huge = await gz({ format: "bento", version: 2, sheets: [{ rows: [new Array(65_537).fill("x")] }] });
    const msg = await rejects(decodeBento(huge, emptyBook(), makeSheet(emptyBook())));
    ok(msg && /too big/.test(msg), "a sheet wider than 65,536 columns is refused with a clear message");
  }

  /* ---- Version 1 files (a single sheet at the top level). ---- */
  {
    const v1 = await gz({ format: "bento", version: 1, rows: [["a", "b"], ["1", "=A2+1"]], frozenRows: 1 });
    const bk = emptyBook();
    await decodeBento(v1, bk, makeSheet(bk));
    eq(bk.sheets.length, 1, "v1 file opens as one sheet");
    eq([bk.sheets[0].raw(1, 1), bk.sheets[0].display(1, 1), bk.sheets[0].frozenRows], ["=A2+1", "2", 1], "v1 file contents");
  }

  /* ---- Files Bento can't read. ---- */
  {
    const newer = await gz({ format: "bento", version: 99, sheets: [{ rows: [["a"]] }] });
    const msg = await rejects(decodeBento(newer, emptyBook(), makeSheet(emptyBook())));
    ok(msg && /newer version/.test(msg), "a file from a newer version is refused with a clear message");
    const notBento = await gz({ format: "other", version: 2, sheets: [] });
    ok(await rejects(decodeBento(notBento, emptyBook(), makeSheet(emptyBook()))), "a gzip file that isn't Bento is refused");
    ok(await rejects(decodeBento(new Uint8Array([1, 2, 3]), emptyBook(), makeSheet(emptyBook()))), "random bytes are refused");
  }

  done("BENTO");
})();

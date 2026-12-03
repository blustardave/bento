/* Filter by condition (greater than, contains, is empty…) next to filter by values. */
import { Doc, Book } from "../src/doc";
import { encodeBento, decodeBento } from "../src/bento";
import { condMatches, condReady, type FilterCond } from "../src/filtercond";
import { eq, ok, done } from "./assert";

const m = (op: FilterCond["op"], t: string, a?: string, b?: string) => condMatches({ op, a, b }, t);

/* The conditions themselves. */
eq([m("empty", ""), m("empty", " "), m("empty", "x"), m("notEmpty", "x")], [true, true, false, true], "empty / not empty");
eq([m("contains", "Apple pie", "PIE"), m("notContains", "Apple", "pie"), m("starts", "Apple", "ap"), m("ends", "Apple", "LE")], [true, true, true, true], "text tests ignore case");
eq([m("is", "Apple", "apple"), m("is", "Apples", "apple"), m("isNot", "Pear", "apple")], [true, false, true], "text is exactly / is not");
eq([m("gt", "12", "10"), m("gt", "10", "10"), m("ge", "10", "10"), m("lt", "1,000", "2000"), m("le", "£5", "5")], [true, false, true, true, true], "number comparisons read formatted numbers");
eq([m("gt", "", "0"), m("lt", "abc", "10")], [false, false], "blanks and text don't pass number tests");
eq([m("eq", "1,000", "1000"), m("eq", "Red", "red"), m("ne", "5", "6")], [true, true, true], "equal to: numbers as numbers, else text");
eq([m("between", "5", "1", "10"), m("between", "5", "10", "1"), m("between", "11", "1", "10"), m("notBetween", "11", "1", "10")], [true, true, false, true], "between, either way round");
eq([m("before", "2026-01-03", "4 Jan 2026"), m("after", "05/01/2026", "2026-01-04"), m("on", "4 Jan 2026", "2026-01-04"), m("before", "soon", "2026-01-04")], [true, true, true, false], "dates in any common spelling");
eq([condReady({ op: "gt", a: "" }), condReady({ op: "gt", a: "abc" }), condReady({ op: "gt", a: "3" }), condReady({ op: "between", a: "1" }), condReady({ op: "empty" }), condReady({ op: "before", a: "tomorrow" })],
  [false, false, true, false, true, false], "a condition is only usable once its values make sense");

function sheet() {
  const d = new Doc("t", null);
  d.load([["Name", "Score", "Note"], ["Ann", "12", "ok"], ["Bob", "3", ""], ["Cat", "30", "late"], ["Dan", "", "x"]]);
  d.frozenRows = 1;
  return d;
}
const shown = (d: Doc, col = 0) => Array.from({ length: d.view ? d.view.length : d.rows.length }, (_, i) => d.raw(d.dataRow(i), col));

/* Filtering with a condition, alone and with values, undone in one step. */
{
  const d = sheet();
  d.setFilter(1, null, { op: "gt", a: "10" });
  eq(shown(d), ["Name", "Ann", "Cat"], "only scores over 10 show; the header stays");
  ok(d.isFiltered(1) && d.isFiltered() && !d.isFiltered(0), "the column counts as filtered");
  d.setFilter(1, new Set(["30"]), { op: "gt", a: "10" });
  eq(shown(d), ["Name", "Ann"], "a condition and hidden values together");
  d.undo();
  eq(shown(d), ["Name", "Ann", "Cat"], "undo puts the previous filter back");
  d.setFilter(2, null, { op: "notEmpty" });
  eq(shown(d), ["Name", "Ann", "Cat"], "a second column filter narrows further");
  d.clearFilters();
  eq([d.view, d.isFiltered()], [null, false], "clearing removes conditions too");
  d.undo();
  eq(shown(d), ["Name", "Ann", "Cat"], "and undo brings them back");
  const before = d.book.historyLength;
  d.setFilter(2, null, { op: "notEmpty" });
  eq(d.book.historyLength, before, "setting the same filter again isn't a new step");
}

/* Conditions follow their column when columns are inserted, deleted or moved. */
{
  const d = sheet();
  d.setFilter(1, null, { op: "lt", a: "20" });
  d.insertCols(0, 1);
  ok(d.conds.has(2) && !d.conds.has(1), "inserting a column before moves the condition right");
  eq(shown(d, 1), ["Name", "Ann", "Bob"], "and it still filters the same data");
  d.undo();
  ok(d.conds.has(1), "undo moves it back");
  d.deleteCols(0, 1);
  ok(d.conds.has(0) && !d.conds.has(1), "deleting a column before moves it left");
  d.undo();
  d.deleteCols(1, 1);
  eq([d.conds.size, d.view], [0, null], "deleting the filtered column removes its condition");
  d.undo();
  ok(d.conds.has(1), "undo brings the condition back");
}

(async () => {
  /* Saved in a .bento and read back; bad conditions in a file are dropped. */
  const book = new Book("t.bento", "/t.bento");
  const d = new Doc("t.bento", "/t.bento", book);
  book.sheets.push(d);
  d.load([["h"], ["1"], ["5"]]);
  d.frozenRows = 1;
  d.setFilter(0, new Set(["1"]), { op: "between", a: "0", b: "9" });
  const back = new Book("t.bento", "/t.bento");
  const first = new Doc("t.bento", "/t.bento", back);
  back.sheets.push(first);
  await decodeBento(await encodeBento(book), back, (n) => { const s = new Doc(n, null, back); s.sheetName = n; return s; });
  const s = back.sheets[0];
  eq([s.conds.get(0), [...(s.filters.get(0) ?? [])]], [{ op: "between", a: "0", b: "9" }, ["1"]], "conditions and values round-trip");
  s.refreshView();
  eq(shown(s), ["h", "5"], "and filter on open");

  const file = { format: "bento", version: 2, sheets: [{ name: "S", rows: [["a"]], filters: {}, filterConds: {
    "0": { op: "gt", a: "1" }, "1": { op: "evil" }, "-1": { op: "empty" }, "2": "x", "3": { op: "contains", a: 5, b: "y".repeat(5000) },
  } }] };
  const stream = new Blob([JSON.stringify(file)]).stream().pipeThrough(new CompressionStream("gzip"));
  const bk = new Book("e.bento", null);
  bk.sheets.push(new Doc("e.bento", null, bk));
  await decodeBento(new Uint8Array(await new Response(stream).arrayBuffer()), bk, (n) => { const x = new Doc(n, null, bk); x.sheetName = n; return x; });
  const e = bk.sheets[0];
  eq([...e.conds.keys()].sort(), [0, 3], "unknown tests and bad columns are dropped");
  eq([e.conds.get(3)?.a, e.conds.get(3)?.b?.length], [undefined, 1000], "values must be text, and are capped");

  done("FILTER");
})();

/* Undo bugs found by hand (AUDIT.md C3, C5). C5: each sheet has its own undo
 * history today, but some edits change formulas on other sheets. */
import { Doc, Book } from "../src/doc";
import { eq, done } from "./assert";

function twoSheets() {
  const book = new Book("b", null);
  const s1 = new Doc("b", null, book); s1.sheetName = "Sheet1"; book.sheets.push(s1);
  const s2 = new Doc("b", null, book); s2.sheetName = "Sheet2"; book.sheets.push(s2);
  return { book, s1, s2 };
}

/* Undo on one sheet must not overwrite a later edit on another. */
{
  const { s1, s2 } = twoSheets();
  s1.load([["1"], ["2"], ["3"]]);
  s2.load([["=Sheet1!A2"]]);
  s1.insertRows(0, 1);
  eq(s2.raw(0, 0), "=Sheet1!A3", "inserting a row rewrites references on other sheets");
  s2.setCells([{ r: 0, c: 0, v: "user typed this" }]);
  // One history for the file: the later edit on Sheet2 is undone first, then the insert.
  const first = s1.book.undo();
  eq([first?.doc === s2, s2.raw(0, 0)], [true, "=Sheet1!A3"], "undo takes back the later edit on Sheet2 first, and shows Sheet2");
  const second = s1.book.undo();
  eq([second?.doc === s1, s2.raw(0, 0), s1.rows.length], [true, "=Sheet1!A2", 3], "then the insert on Sheet1, putting the reference back");
  s1.book.redo(); s1.book.redo();
  eq([s2.raw(0, 0), s1.rows.length], ["user typed this", 4], "redo brings both back: nothing typed later is lost");
}

/* Undo and redo after a sheet rename keep formulas working. */
{
  const { book, s1, s2 } = twoSheets();
  s1.load([["5"]]);
  s2.load([[""]]);
  s2.setCells([{ r: 0, c: 0, v: "=Sheet1!A1" }]);
  book.renameSheet(s1, "Data");
  eq([s2.raw(0, 0), s2.display(0, 0)], ["=Data!A1", "5"], "renaming a sheet rewrites formulas that use it");
  s2.undo();
  eq([s1.sheetName, s2.raw(0, 0), s2.display(0, 0)], ["Sheet1", "=Sheet1!A1", "5"], "undoing a sheet rename puts the name and formulas back");
  s2.redo();
  eq([s1.sheetName, s2.raw(0, 0), s2.display(0, 0)], ["Data", "=Data!A1", "5"], "redo renames it again, formulas still working");
}

/* Adding, deleting, moving, colouring and protecting sheets are undo steps. */
{
  const { book, s1, s2 } = twoSheets();
  s1.load([["5"]]);
  s2.load([["=Sheet1!A1*2"]]);
  const s3 = new Doc("b", null, book); s3.sheetName = "Sheet3";
  book.addSheet(s3, 1);
  eq(book.sheets.map((d) => d.sheetName), ["Sheet1", "Sheet3", "Sheet2"], "add a sheet");
  eq(book.undo()?.doc === s1, true, "undoing the add shows the sheet that was on screen");
  eq(book.sheets.length, 2, "and removes the sheet");
  book.redo();
  eq(book.sheets.map((d) => d.sheetName), ["Sheet1", "Sheet3", "Sheet2"], "redo adds it back in place");

  book.deleteSheet(s1);
  eq([book.sheets.length, s2.display(0, 0)], [2, "#REF!"], "deleting Sheet1 breaks the reference to it");
  eq(book.undo()?.doc === s1, true, "undoing the delete shows the sheet again");
  eq([book.sheets.indexOf(s1), s2.display(0, 0)], [0, "10"], "in its old place, with the reference working");

  book.moveSheet(0, 2);
  eq(book.sheets.map((d) => d.sheetName), ["Sheet3", "Sheet2", "Sheet1"], "move a sheet");
  book.undo();
  eq(book.sheets.map((d) => d.sheetName), ["Sheet1", "Sheet3", "Sheet2"], "undo moves it back");

  book.setTabColor(s2, "@red");
  book.setProtected(s2, true);
  book.undo(); book.undo();
  eq([s2.tabColor, s2.protected], [undefined, false], "tab colour and protection undo");

  book.markSaved();
  eq(book.dirty, false, "saved");
  book.renameSheet(s3, "Notes");
  eq(book.dirty, true, "a sheet step makes the file unsaved");
  book.undo();
  eq(book.dirty, false, "and undoing it makes it saved again");
}

/* A transaction makes several steps one. */
{
  const d = new Doc("t", null);
  d.load([["a", "b"]]);
  d.book.transaction("Paste", () => {
    d.setCells([{ r: 0, c: 0, v: "x" }]);
    d.setRowHeights([0], 40);
    d.setFilter(1, new Set(["zzz"]));
  });
  eq(d.book.historyLength, 1, "three changes, one undo step");
  d.undo();
  eq([d.raw(0, 0), d.rowMeta().heights, d.filters.size], ["a", [], 0], "one undo takes all three back");
  d.redo();
  eq([d.raw(0, 0), d.rowMeta().heights, d.filters.size], ["x", [[0, 40]], 1], "one redo brings them back");
}

/* Filters are undo steps (U9): undo after "sort, then filter" takes back the filter, not the sort. */
{
  const d = new Doc("t", null);
  d.load([["k"], ["b"], ["a"], ["c"]]);
  d.frozenRows = 1;
  d.sortBy(0, false);
  d.setFilter(0, new Set(["c"]));
  d.undo();
  eq([d.filters.size, d.rows.map((r) => r[0])], [0, ["k", "a", "b", "c"]], "undo removes the filter and keeps the sort");
}

/* Insert below the data, move a row, undo both (C3). */
{
  const d = new Doc("t", null);
  d.load([["a"], ["b"], ["c"], ["d"], ["e"]]);
  const col = () => d.rows.map((r) => r[0] ?? "");
  d.insertRows(5, 1, 4); // "Insert 1 row below" on the last row
  d.moveBlock("row", 0, 1, 2, d.sel); // drag row 1 down two places
  eq(col().slice(0, 5), ["b", "c", "a", "d", "e"], "the row moves");
  d.undo();
  eq(col().slice(0, 5), ["a", "b", "c", "d", "e"], "undoing the move puts it back");
  d.undo();
  eq(col().filter((v) => v !== ""), ["a", "b", "c", "d", "e"], "undoing the insert keeps every row");
  d.redo(); d.redo();
  eq(col().slice(0, 5), ["b", "c", "a", "d", "e"], "redoing both moves the row again");
}

/* Inserting rows below the data still moves formulas that point below it (C3). */
{
  const d = new Doc("t", null);
  d.load([["1", "=A10"], ["2", ""]]);
  d.insertRows(5, 2);
  eq(d.raw(0, 1), "=A12", "a reference below the insert point moves down");
  d.undo();
  eq(d.raw(0, 1), "=A10", "and back on undo");
}

/* Redo keeps hidden rows, row heights and range renames on rows typed below the data (D5). */
{
  const d = new Doc("t", null);
  d.load([["a"], ["b"]]);
  d.insertRows(1, 1);
  d.setCells([{ r: 9, c: 0, v: "typed" }]);
  d.setRowsHidden([9], true);
  d.setRowHeights([9], 50);
  for (let i = 0; i < 4; i++) d.undo();
  for (let i = 0; i < 4; i++) d.redo();
  eq([d.raw(9, 0), d.rowMeta()], ["typed", { heights: [[9, 50]], hidden: [9] }], "row 10 is still typed in, hidden and 50 high after undo and redo");

  const book = new Book("b", null);
  const s = new Doc("b", null, book); book.sheets.push(s);
  s.load([["1"], ["2"]]);
  s.changeNames((m) => m.set("FOO", { name: "Foo", ref: "Sheet1!$A$1:$A$2" }));
  s.insertRows(0, 1);
  s.setCells([{ r: 5, c: 1, v: "=SUM(Foo)" }]);
  s.renameName("Foo", "Bar", "Sheet1!$A$2:$A$3");
  for (let i = 0; i < 3; i++) s.undo();
  for (let i = 0; i < 3; i++) s.redo();
  eq([s.raw(5, 1), s.display(5, 1)], ["=SUM(Bar)", "3"], "a range rename still applies to a formula typed below the data after undo and redo");
}

done("UNDO");

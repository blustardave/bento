/* The grid's editing commands: copy, cut, paste, fill, move, clear (AUDIT.md T3, C4, D4).
 * Grid draws on a canvas; jsdom has no canvas, so a stub context stands in for it. */
import "./dom";
import { eq, ok, done } from "./assert";

const g = globalThis as Record<string, unknown>;
const win = window as unknown as Record<string, unknown> & { HTMLCanvasElement: { prototype: { getContext: unknown } } };
g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
g.requestAnimationFrame = (f: () => void) => setTimeout(f, 0);
g.cancelAnimationFrame = () => {};
g.HTMLCanvasElement = win.HTMLCanvasElement;
g.devicePixelRatio = 1;
win.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, {
  get: (_t, k) => k === "measureText"
    ? (s: string) => ({ width: s.length * 7, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 })
    : () => {},
  set: () => true,
});
document.body.innerHTML = `<div id="grid-wrap"><canvas id="grid-canvas"></canvas><div id="scroller"><div id="spacer"></div></div><textarea id="editor"></textarea><textarea id="keysink"></textarea></div>`;

// Imported after the stubs above are in place (esbuild keeps require order).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Grid } = require("../src/grid") as typeof import("../src/grid");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Doc, Book } = require("../src/doc") as typeof import("../src/doc");

type GridT = InstanceType<typeof Grid>;
type DocT = InstanceType<typeof Doc>;
const notices: string[] = [];
const grid: GridT = new Grid({
  onChange() {}, onSelection() {}, onContextMenu() {},
  onConfirm: async () => true,
  onNotice: (s: string) => notices.push(s),
} as unknown as ConstructorParameters<typeof Grid>[0]);

function mk(rows: string[][]): DocT {
  const b = new Book("x", null);
  const d = new Doc("x", null, b);
  b.sheets.push(d);
  d.load(rows);
  d.loading = null;
  grid.setDoc(d);
  return d;
}
const col = (d: DocT, c: number) => d.rows.map((r) => r[c] ?? "");

(async () => {
  /* Copy and paste inside Bento shifts relative references. */
  let d = mk([["1", "=A1*2"], ["2", ""], ["3", ""]]);
  d.sel = { ar: 0, ac: 1, fr: 0, fc: 1 };
  const t = grid.copy();
  d.sel = { ar: 2, ac: 1, fr: 2, fc: 1 };
  grid.paste(t!);
  eq(d.raw(2, 1), "=A3*2", "internal paste shifts references");
  d.undo();
  eq(d.raw(2, 1), "", "paste undoes");

  /* Cut and paste moves the cells in one undo step. */
  d = mk([["1", "=A1*2"], ["2", ""], ["3", ""]]);
  d.sel = { ar: 0, ac: 0, fr: 1, fc: 0 };
  const t2 = grid.copy(true);
  d.sel = { ar: 0, ac: 3, fr: 0, fc: 3 };
  grid.paste(t2!);
  eq([d.raw(0, 0), d.raw(1, 0), d.raw(0, 3), d.raw(1, 3)], ["", "", "1", "2"], "cut and paste moves the values");
  eq(d.raw(0, 1), "=D1*2", "a formula pointing at cut cells follows them");
  d.undo();
  eq([d.raw(0, 0), d.raw(1, 0), d.raw(0, 3), d.raw(0, 1)], ["1", "2", "", "=A1*2"], "cut and paste undoes in one step, formulas included");
  d.redo();
  eq(d.raw(0, 1), "=D1*2", "and redoes");

  /* Formulas follow moved cells (D4). */
  {
    const { moveRefsFormula } = require("../src/formula") as typeof import("../src/formula");
    const R = { r0: 0, c0: 0, r1: 2, c1: 0 }; // A1:A3 moved 1 down, 3 right (to D2:D4)
    eq(moveRefsFormula("=A1+$A$2+B1", R, 1, 3), "=D2+$D$3+B1", "single references inside the block move, $ or not");
    eq(moveRefsFormula("=SUM(A1:A3)", R, 1, 3), "=SUM(D2:D4)", "a range inside the block moves");
    eq(moveRefsFormula("=SUM(A1:A5)", R, 1, 3), "=SUM(A1:A5)", "a range sticking out of the block stays");
    eq(moveRefsFormula("=SUM(A:A)+Other!A1", R, 1, 3), "=SUM(A:A)+Other!A1", "whole columns and other sheets' cells stay");
    eq(moveRefsFormula("=== see A1 ===", R, 1, 3), "=== see A1 ===", "text that isn't a formula stays");

    d = mk([["1", "=A1*2", "=SUM(A1:A2)"], ["2", "", ""]]);
    await grid.moveCells({ r0: 0, c0: 0, r1: 1, c1: 0 }, { r0: 0, c0: 3, r1: 1, c1: 3 }, false);
    eq([d.raw(0, 1), d.raw(0, 2), d.display(0, 2)], ["=D1*2", "=SUM(D1:D2)", "3"], "a drag-move updates formulas pointing at the moved cells");
    d.undo();
    eq([d.raw(0, 1), d.raw(0, 2)], ["=A1*2", "=SUM(A1:A2)"], "and undo puts them back");

    const b = new Book("b", null);
    const one = new Doc("b", null, b); one.sheetName = "Sheet1"; b.sheets.push(one);
    const two = new Doc("b", null, b); two.sheetName = "Sheet2"; b.sheets.push(two);
    one.load([["5"]]); two.load([["=Sheet1!A1+1"]]);
    one.loading = null; grid.setDoc(one);
    one.sel = { ar: 0, ac: 0, fr: 0, fc: 0 };
    const t3 = grid.copy(true);
    one.sel = { ar: 2, ac: 2, fr: 2, fc: 2 };
    grid.paste(t3!);
    eq([two.raw(0, 0), two.display(0, 0)], ["=Sheet1!C3+1", "6"], "a formula on another sheet follows a cut and paste");
  }

  /* Text from another app (tab-separated, quoted newlines). */
  d = mk([]);
  d.sel = { ar: 0, ac: 0, fr: 0, fc: 0 };
  grid.paste('a\t"x\ny"\r\n1\t2\r\n');
  eq(d.rows.slice(0, 2), [["a", "x\ny"], ["1", "2"]], "external tab-separated paste");

  /* One value pasted onto a range fills it. */
  d = mk([]);
  d.sel = { ar: 0, ac: 0, fr: 2, fc: 1 };
  grid.paste("z");
  eq(d.rows.slice(0, 3), [["z", "z"], ["z", "z"], ["z", "z"]], "a single value fills the selection");

  /* Filtered views: paste and clear touch visible rows only. */
  d = mk([["k"], ["a"], ["b"], ["a"], ["b"]]);
  d.frozenRows = 1;
  d.setFilter(0, new Set(["b"]));
  d.sel = { ar: 1, ac: 1, fr: 1, fc: 1 };
  grid.paste("X\r\nY\r\n");
  eq(col(d, 1), ["", "X", "", "Y", ""], "paste into a filtered view lands on visible rows only");
  d.sel = { ar: 1, ac: 0, fr: 2, fc: 1 };
  grid.clear();
  eq(col(d, 0), ["k", "", "b", "", "b"], "clear in a filtered view clears visible rows only");

  /* Fill. */
  d = mk([["1"], ["2"]]);
  grid.fill({ r0: 0, c0: 0, r1: 1, c1: 0 }, { r0: 0, c0: 0, r1: 4, c1: 0 }, false);
  eq(col(d, 0), ["1", "2", "3", "4", "5"], "fill continues a series");
  d = mk([["5", "=A1+1"], ["", ""], ["", ""]]);
  d.sel = { ar: 0, ac: 0, fr: 2, fc: 1 };
  grid.fillDown();
  eq(col(d, 1), ["=A1+1", "=A2+1", "=A3+1"], "fill down shifts formulas");

  /* Drag-move. */
  d = mk([["a", "b"], ["c", "d"]]);
  await grid.moveCells({ r0: 0, c0: 0, r1: 0, c1: 0 }, { r0: 1, c0: 1, r1: 1, c1: 1 }, false);
  eq(d.rows, [["", "b"], ["c", "a"]], "move overwrites after asking");
  d.undo();
  eq(d.rows, [["a", "b"], ["c", "d"]], "move undoes");

  d = mk([["x"], ["x"], ["y"], [""]]);
  d.format([{ r: 0, c: 0 }, { r: 1, c: 0 }, { r: 2, c: 0 }], (s) => ({ ...s, b: true }));
  await grid.moveCells({ r0: 0, c0: 0, r1: 2, c1: 0 }, { r0: 1, c0: 0, r1: 3, c1: 0 }, false);
  eq(col(d, 0), ["", "x", "x", "y"], "moving a block onto an overlapping spot keeps every value");
  eq([1, 2, 3].map((r) => !!d.style(r, 0).b), [true, true, true], "moving a block onto an overlapping spot keeps bold");
  d.undo();
  eq([col(d, 0), [0, 1, 2].map((r) => !!d.style(r, 0).b)], [["x", "x", "y", ""], [true, true, true]], "an overlapping move undoes in one step");
  d = mk([["a", "b", "c", ""]]);
  await grid.moveCells({ r0: 0, c0: 0, r1: 0, c1: 2 }, { r0: 0, c0: 1, r1: 0, c1: 3 }, false);
  eq(d.rows[0], ["", "a", "b", "c"], "moving a block sideways onto itself keeps every value");

  /* ---- Deselecting ---- */
  {
    const { subtractRect, selFromRects, allRects } = require("../src/doc") as typeof import("../src/doc");
    const R = (r0: number, c0: number, r1: number, c1: number) => ({ r0, c0, r1, c1 });
    eq(subtractRect(R(0, 0, 4, 4), R(2, 2, 2, 2)), [R(0, 0, 1, 4), R(3, 0, 4, 4), R(2, 0, 2, 1), R(2, 3, 2, 4)], "taking a cell out of the middle leaves four ranges");
    eq(subtractRect(R(0, 0, 4, 4), R(0, 0, 4, 4)), [], "taking everything out leaves nothing");
    eq(subtractRect(R(0, 0, 4, 4), R(6, 6, 7, 7)), [R(0, 0, 4, 4)], "taking out cells outside leaves the range");
    eq(subtractRect(R(0, 0, 4, 4), R(0, 0, 4, 1)), [R(0, 2, 4, 4)], "taking out the first two columns");
    eq(selFromRects([R(0, 0, 1, 4), R(3, 0, 4, 4)], 0, 0), { ar: 0, ac: 0, fr: 1, fc: 4, extra: [R(3, 0, 4, 4)] }, "the active cell stays where it was");
    eq(selFromRects([R(3, 0, 4, 4)], 0, 0), { ar: 3, ac: 0, fr: 4, fc: 4 }, "the active cell moves when it was taken out");
    eq(selFromRects([], 0, 0), null, "nothing left");

    type G = { onSinkKey(e: KeyboardEvent): void; startRemoval(z: string, x: number, y: number, ext: boolean): boolean; colLeft(c: number): number; rowTop(r: number): number };
    const gg = grid as unknown as G;
    const at = (r: number, c: number) => [gg.colLeft(c) + 2, gg.rowTop(r) + 2] as const;
    const press = (key: string) => gg.onSinkKey(new KeyboardEvent("keydown", { key }));
    d = mk(Array.from({ length: 10 }, () => Array.from({ length: 10 }, () => "x")));

    grid.select({ ar: 1, ac: 1, fr: 5, fc: 5, extra: [R(8, 8, 9, 9)] }, false);
    press("Escape");
    eq(d.sel, { ar: 1, ac: 1, fr: 1, fc: 1 }, "Escape leaves only the active cell selected");

    grid.select({ ar: 1, ac: 1, fr: 5, fc: 5 }, false);
    const [x1, y1] = at(3, 3);
    eq(gg.startRemoval("cell", x1, y1, false), true, "⌘-click inside the selection is a removal");
    eq(allRects(d.sel).some((q) => 3 >= q.r0 && 3 <= q.r1 && 3 >= q.c0 && 3 <= q.c1), false, "the clicked cell is no longer selected");
    eq(allRects(d.sel).reduce((n, q) => n + (q.r1 - q.r0 + 1) * (q.c1 - q.c0 + 1), 0), 24, "the other 24 cells still are");
    eq([d.sel.ar, d.sel.ac], [1, 1], "the active cell didn't move");

    const [x2, y2] = at(4, 5);
    gg.startRemoval("cell", x2, y2, true);
    eq(allRects(d.sel).reduce((n, q) => n + (q.r1 - q.r0 + 1) * (q.c1 - q.c0 + 1), 0), 19, "⌘⇧-click extends the removal to C3:E4 (6 cells out)");

    const [x3, y3] = at(8, 8);
    eq(gg.startRemoval("cell", x3, y3, false), false, "⌘-click outside the selection isn't a removal (it adds a range)");

    grid.select({ ar: 2, ac: 2, fr: 2, fc: 2 }, false);
    gg.startRemoval("cell", ...at(2, 2), false);
    eq(d.sel, { ar: 2, ac: 2, fr: 2, fc: 2 }, "taking out the only selected cell leaves it selected (there's always a cell)");
  }

  /* Hidden rows and filters keep the spare rows below the data (D6). */
  {
    d = mk([["a"], ["b"]]);
    d.setRowsHidden([1], true);
    eq(d.displayRows(), 999, "hiding a row keeps the empty rows below the data (1,000 rows, one hidden)");
    d.sel = { ar: 0, ac: 1, fr: 0, fc: 1 };
    grid.paste(Array.from({ length: 10 }, (_, i) => "p" + i).join("\r\n"));
    eq(d.rows.map((r) => r[1] ?? "").filter(Boolean).length, 10, "pasting 10 rows into a sheet with a hidden row writes all 10");
    eq(d.raw(1, 1), "", "and skips the hidden row");

    d = mk([["k"], ["x"], ["y"]]);
    d.frozenRows = 1;
    d.setFilter(0, new Set(["x"]));
    eq(d.displayRows(), 999, "filtering keeps the empty rows below the data (one row filtered out)");
    d.sel = { ar: 3, ac: 0, fr: 3, fc: 0 };
    grid.paste("below");
    eq(d.rows.length >= 4 && d.rows.some((r) => r[0] === "below"), true, "typing below a filtered list works");
  }

  done("GRID");
  process.exit(process.exitCode ?? 0); // Grid leaves timers running
})();

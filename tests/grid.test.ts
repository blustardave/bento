/* The grid's editing commands: copy, cut, paste, fill, move, clear (AUDIT.md T3, C4, D4).
 * Grid draws on a canvas; jsdom has no canvas, so a stub context stands in for it. */
import "./dom";
import { eq, knownBug, done } from "./assert";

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
  knownBug("D4", d.raw(0, 1), "=D1*2", "a formula pointing at cut cells follows them");
  d.undo();
  eq([d.raw(0, 0), d.raw(1, 0), d.raw(0, 3)], ["1", "2", ""], "cut and paste undoes in one step");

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
  knownBug("C4", col(d, 0), ["", "x", "x", "y"], "moving a block onto an overlapping spot keeps every value");
  knownBug("C4", [1, 2, 3].map((r) => !!d.style(r, 0).b), [true, true, true], "moving a block onto an overlapping spot keeps bold");

  done("GRID");
  process.exit(process.exitCode ?? 0); // Grid leaves timers running
})();

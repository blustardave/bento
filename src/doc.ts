import { condMatches, type FilterCond } from "./filtercond";
import { Delimiter, LineEnding, serialize } from "./csv";
import { Encoding } from "./encoding";
import { isErr } from "./fcore";
import { Engine, moveRefsFormula, offsetFormula, remapFormula, renameNameInFormula, renameSheetInFormula, shiftFormula } from "./formula";
import { Style, isEmptyStyle, styleKey, textSerial } from "./format";
import { maxOf, parseNum, pushAll } from "./util";

/** Selection in *display* coordinates (what's on screen, after filtering). */
export interface Sel {
  ar: number; // active cell (the anchor)
  ac: number;
  fr: number; // the other corner of the range
  fc: number;
  /** Extra ranges added with Ctrl+click (display coordinates). */
  extra?: Rect[];
}

export interface Rect { r0: number; c0: number; r1: number; c1: number }

/** Every selected range: the main one first, then any Ctrl+clicked extras. */
export function allRects(s: Sel): Rect[] {
  return [selRect(s), ...(s.extra ?? [])];
}

/** What's left of `a` once `b` is taken out: up to four ranges (none if `b` covers it). */
export function subtractRect(a: Rect, b: Rect): Rect[] {
  if (b.r1 < a.r0 || b.r0 > a.r1 || b.c1 < a.c0 || b.c0 > a.c1) return [a];
  const out: Rect[] = [];
  if (b.r0 > a.r0) out.push({ r0: a.r0, r1: b.r0 - 1, c0: a.c0, c1: a.c1 }); // above
  if (b.r1 < a.r1) out.push({ r0: b.r1 + 1, r1: a.r1, c0: a.c0, c1: a.c1 }); // below
  const r0 = Math.max(a.r0, b.r0), r1 = Math.min(a.r1, b.r1);
  if (b.c0 > a.c0) out.push({ r0, r1, c0: a.c0, c1: b.c0 - 1 }); // left
  if (b.c1 < a.c1) out.push({ r0, r1, c0: b.c1 + 1, c1: a.c1 }); // right
  return out;
}

/**
 * A selection made of `rects`. The active cell stays where it was if it's
 * still selected; otherwise it moves to the top-left of the last range.
 * Null if nothing is left.
 */
export function selFromRects(rects: Rect[], ar: number, ac: number): Sel | null {
  if (!rects.length) return null;
  let i = rects.findIndex((q) => ar >= q.r0 && ar <= q.r1 && ac >= q.c0 && ac <= q.c1);
  if (i < 0) { i = rects.length - 1; ar = rects[i].r0; ac = rects[i].c0; }
  const m = rects[i];
  if ((ar !== m.r0 && ar !== m.r1) || (ac !== m.c0 && ac !== m.c1)) { ar = m.r0; ac = m.c0; }
  // The active cell is a corner of its range: the range runs to the opposite corner.
  const sel: Sel = { ar, ac, fr: ar === m.r0 ? m.r1 : m.r0, fc: ac === m.c0 ? m.c1 : m.c0 };
  const extra = rects.filter((_, k) => k !== i);
  if (extra.length) sel.extra = extra;
  return sel;
}

export function selRect(s: Sel): Rect {
  return {
    r0: Math.min(s.ar, s.fr), r1: Math.max(s.ar, s.fr),
    c0: Math.min(s.ac, s.fc), c1: Math.max(s.ac, s.fc),
  };
}

interface Op {
  label: string;
  run(): void;   // do / redo
  undo(): void;
  selBefore: Sel;
  selAfter?: Sel;
}

/**
 * One step in a file's undo history. `doc` is the sheet it changed (shown
 * again when it's undone or redone, with `selBefore`/`selAfter`); sheet-level
 * steps (adding or moving sheets) say which sheet to show instead.
 */
export interface Step {
  label: string;
  run(): void;
  undo(): void;
  doc: Doc | null;
  selBefore?: Sel;
  selAfter?: Sel;
  showOnUndo?: () => Doc | undefined;
  showOnRedo?: () => Doc | undefined;
}

/** What undo/redo did: the sheet to show, and the selection to put back (if any). */
export interface UndoResult { doc: Doc; sel: Sel | null }

interface CellChange { r: number; c: number; before: string; after: string; doc?: Doc }

/** A cell edit: a new value, a new style id, or both. */
export interface CellSet { r: number; c: number; v?: string; style?: number }
interface FullChange { r: number; c: number; vb?: string; va?: string; sb?: number; sa?: number }

const NO_STYLE: Style = Object.freeze({}) as Style;

const MAX_UNDO = 300;
let nextId = 1;

export const DEFAULT_WIDTH = 100;

/* ------------------------------ floating objects ------------------------------ */

export type ChartType = "column" | "bar" | "line" | "pie";
export type ShapeType = "rect" | "round" | "ellipse" | "triangle" | "diamond" | "arrow" | "text";

interface ObjectBase {
  id: string;
  /** Top-left corner: a display cell plus an offset into it (unzoomed px). */
  r: number; c: number; dx: number; dy: number;
  /** Size in unzoomed px. */
  w: number; h: number;
}
export interface ChartObject extends ObjectBase { kind: "chart"; chart: ChartType; range: string; title?: string }
export interface ImageObject extends ObjectBase { kind: "image"; img: string }
export interface ShapeObject extends ObjectBase {
  kind: "shape"; shape: ShapeType;
  fill?: string; stroke?: string; text?: string;
  /** Text colour (palette token or hex). */
  color?: string;
}
export type SheetObject = ChartObject | ImageObject | ShapeObject;

export const newId = () => Math.random().toString(36).slice(2, 9);
const cloneObjects = (list: SheetObject[]) => list.map((o) => ({ ...o }));

export class Doc {
  readonly id = nextId++;
  /** The file this sheet belongs to. Name, path and source are the file's. */
  book: Book;
  /** This sheet's own name (shown on the tab at the bottom). */
  sheetName = "Sheet1";
  /** Tab colour (palette token or hex), if any. */
  tabColor: string | undefined;
  /** Protected sheets can't be renamed or deleted. */
  protected = false;
  /** Charts, images, shapes and text boxes floating over the grid (bottom first). */
  objects: SheetObject[] = [];
  /** Image data (data: URLs) by id, used by image objects and images in cells. */
  images = new Map<string, string>();
  get name(): string { return this.book.name; }
  set name(v: string) { this.book.name = v; }
  get path(): string | null { return this.book.path; }
  set path(v: string | null) { this.book.path = v; }
  get source(): import("./native").FileRef | null { return this.book.source; }
  set source(v: import("./native").FileRef | null) { this.book.source = v; }
  rows: string[][] = [];
  cols = 0;
  /**
   * The sheet's size: how many rows and columns it has, whether or not
   * they hold anything (like Sheets: a new sheet is 1,000 × 26). Inserting
   * and deleting rows/columns changes these.
   */
  gridRows = 1000;
  gridCols = 26;
  /** Rows/cols that belong in the saved file even if empty. */
  keepRows = 0;
  keepCols = 0;

  delim: Delimiter = ",";
  eol: LineEnding = "\r\n";
  encoding: Encoding = "utf-8";
  bom = false;
  trailingNewline = true;
  /**
   * Rows that had fewer fields than the widest row in the opened file (or
   * were blank lines). They're written back at their own length instead of
   * being padded with delimiters. Edits that lengthen a row lengthen it here too.
   */
  shortRows = new WeakSet<string[]>();

  widths = new Map<number, number>();
  hidden = new Set<number>();
  /** Rows / columns pinned at the top / left. Row 0 is treated as the header when rows are frozen. */
  frozenRows = 0;
  frozenCols = 0;
  get freezeHeader(): boolean { return this.frozenRows > 0; }
  set freezeHeader(v: boolean) { this.frozenRows = v ? Math.max(1, this.frozenRows) : 0; }

  /** Per-column sets of values to hide. */
  filters = new Map<number, Set<string>>();
  /** Per-column conditions ("greater than 10", "is not empty"): a row shows only if its cell passes. */
  conds = new Map<number, FilterCond>();
  /** Display row → data row. null means "no filter" (identity). */
  view: Int32Array | null = null;

  sel: Sel = { ar: 0, ac: 0, fr: 0, fc: 0 };
  scrollX = 0;
  scrollY = 0;
  loading: number | null = null;
  /**
   * How a CSV saves cells holding formulas: as the formulas themselves (text
   * starting with "=") or as their results. null: not decided yet (asked on
   * save). A CSV whose own cells start with "=" keeps them, so opening and
   * saving it changes nothing.
   */
  saveFormulasAs: "values" | "formulas" | null = null;
  /** Where the file came from, so it can be re-read with other settings. */

  /**
   * Formatting lives beside each row (keyed by the row array itself), so it
   * travels with the row through sorting, inserting and deleting.
   */
  private rowStyles = new WeakMap<string[], number[]>();
  /** Rows taller than default (wrapped text, big fonts), unzoomed px. */
  private rowHeights = new WeakMap<string[], number>();
  tallRows = 0;
  /** Heights set by hand (Resize row…), which win over measured heights. */
  private manualHeights = new WeakMap<string[], number>();
  private manualCount = 0;
  /** Rows hidden by hand (by row identity, so they survive sorting). */
  hiddenRows = new Set<string[]>();
  /** Any row not at the default height? */
  get anyTall(): boolean { return this.tallRows > 0 || this.manualCount > 0; }
  /** Merged ranges, in data coordinates. */
  merges: Rect[] = [];
  /** Style table: id → style. Id 0 is "no formatting". */
  styles: Style[] = [NO_STYLE];
  private styleIds = new Map<string, number>([["{}", 0]]);
  /** Set by the grid: measures how tall a row needs to be. */
  measureRow: ((r: number) => number) | null = null;

  readonly engine: Engine;
  /** Changed in a way that isn't an undo step (freeze panes, CSV settings). */
  dirtyOverride = false;
  /** Bumped on every change, so views know to redraw. */
  version = 0;

  constructor(name: string, path: string | null, book?: Book) {
    this.book = book ?? new Book(name, path);
    if (!book) this.book.sheets.push(this);
    this.engine = new Engine({
      raw: (r, c) => this.raw(r, c),
      rowCount: () => this.rows.length,
      colCount: () => Math.max(1, this.cols),
      sheetName: () => this.sheetName,
      sheet: (name) => this.book.sheets.find((s) => s.sheetName.toLowerCase() === name.toLowerCase())?.engine ?? null,
      definedName: (name) => this.book.names.get(name.toUpperCase())?.ref,
      formulas: () => this.formulaCells(),
      sheetNames: () => this.book.sheets.map((s) => s.sheetName),
    });
  }

  /** Every formula cell (data coordinates). */
  *formulaCells(): Iterable<[number, number]> {
    const rows = this.rows;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      for (let c = 0; c < row.length; c++) if (row[c].charCodeAt(0) === 61) yield [r, c];
    }
  }

  /* ----------------------------- reading ----------------------------- */

  raw(r: number, c: number): string {
    const row = this.rows[r];
    if (!row) return "";
    const v = row[c];
    return v === undefined ? "" : v;
  }

  display(r: number, c: number): string {
    return this.engine.display(r, c);
  }

  /** Rows shown in the grid (includes spare empty rows when unfiltered). */
  displayRows(): number {
    // Filtered or with hidden rows, the spare empty rows below the data still follow.
    if (this.view) return this.view.length + Math.max(0, this.gridRows - this.rows.length);
    return Math.max(this.gridRows, this.rows.length);
  }

  displayCols(): number {
    return Math.max(this.gridCols, this.cols);
  }

  dataRow(d: number): number {
    if (!this.view) return d;
    return d < this.view.length ? this.view[d] : this.rows.length + (d - this.view.length);
  }

  /** Data row → display row, or -1 if it's filtered out. */
  displayRow(r: number): number {
    if (!this.view) return r;
    // view is sorted ascending, so binary search.
    let lo = 0, hi = this.view.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      const v = this.view[m];
      if (v === r) return m;
      if (v < r) lo = m + 1; else hi = m - 1;
    }
    return -1;
  }

  width(c: number): number {
    if (this.hidden.has(c)) return 0;
    return this.widths.get(c) ?? DEFAULT_WIDTH;
  }

  /** Unsaved changes in the file this sheet belongs to (undo history is per file). */
  get dirty(): boolean {
    return this.book.dirty;
  }

  /** Called by Book.markSaved. */
  markSaved() {
    this.dirtyOverride = false;
    this.keepRows = this.rows.length;
    this.keepCols = this.cols;
  }

  /** Mark as changed without an undo step (e.g. changing the save format). */
  markDirty() {
    this.dirtyOverride = true;
    this.version++;
  }

  /** Does any cell hold a working formula? (Text like "=== Totals ===" doesn't count.) */
  hasFormulas(): boolean {
    for (const row of this.rows) for (const v of row) if (v.charCodeAt(0) === 61 && !this.engine.isNotAFormula(v)) return true;
    return false;
  }

  /* ---------------------------- low level ---------------------------- */

  private put(r: number, c: number, v: string) {
    // Pasting past the edge makes the sheet bigger, as in Sheets.
    if (r >= this.gridRows) this.gridRows = r + 1;
    if (c >= this.gridCols) this.gridCols = c + 1;
    while (this.rows.length <= r) this.rows.push([]);
    const row = this.rows[r];
    while (row.length < c) row.push("");
    row[c] = v;
    if (v !== "" && c >= this.cols) this.cols = c + 1;
    this.engine.noteCell(r, c, v);
  }

  private changed() {
    // Formulas on other sheets may read this one.
    for (const s of this.book.sheets) if (s !== this) s.engine.invalidate();
    this.engine.invalidate();
    this.version++;
  }

  private push(op: Op) {
    // Every step remembers the merges before and after, so undo/redo of
    // structural changes puts merged cells back exactly.
    // Floating objects too, since inserting/deleting rows moves them.
    const mBefore = this.merges.map((m) => ({ ...m }));
    const gBefore = [this.gridRows, this.gridCols];
    const oBefore = cloneObjects(this.objects);
    // Defined names belong to the whole file, not this sheet: only put them
    // back if this step itself changed them (e.g. deleting rows a name
    // pointed at). Otherwise an undo here would wipe names made since.
    const nBefore = new Map(this.book.names);
    let mAfter: Rect[] = [];
    let gAfter = gBefore;
    let oAfter: SheetObject[] = [];
    const run = op.run, undo = op.undo;
    op.run();
    mAfter = this.merges.map((m) => ({ ...m }));
    gAfter = [this.gridRows, this.gridCols];
    oAfter = cloneObjects(this.objects);
    const namesChanged = !sameNames(nBefore, this.book.names);
    const nAfter = namesChanged ? new Map(this.book.names) : null;
    const setNames = (m: Map<string, { name: string; ref: string }>) => { this.book.names = new Map(m); this.book.recalcAll(); };
    this.book.record({
      label: op.label,
      doc: this,
      selBefore: op.selBefore,
      selAfter: op.selAfter,
      undo: () => { undo(); this.merges = mBefore.map((m) => ({ ...m })); [this.gridRows, this.gridCols] = gBefore; this.objects = cloneObjects(oBefore); if (namesChanged) setNames(nBefore); this.afterStep(); },
      run: () => { run(); this.merges = mAfter.map((m) => ({ ...m })); [this.gridRows, this.gridCols] = gAfter; this.objects = cloneObjects(oAfter); if (nAfter) setNames(nAfter); this.afterStep(); },
    });
    this.changed();
  }

  /** After a step on this sheet is undone or redone. */
  private afterStep() {
    this.refreshView();
    this.changed();
  }

  get canUndo() { return this.book.canUndo; }
  get canRedo() { return this.book.canRedo; }

  /** Undo the file's last step (whichever sheet it was on). The selection it restores, if any. */
  undo(): Sel | null {
    return this.book.undo()?.sel ?? null;
  }

  redo(): Sel | null {
    return this.book.redo()?.sel ?? null;
  }

  /* ------------------------------ edits ------------------------------ */

  /** Set many cells' values and/or styles (data coordinates) as one undoable step. */
  /**
   * Change cells as one undo step. `moved`: these edits move a block of cells
   * (cut and paste, or drag) from `from` by (dr, dc) in data rows, so
   * formulas anywhere that point into the block follow it, in the same step.
   */
  setCells(cells: CellSet[], label = "Edit", selAfter?: Sel, moved?: { from: Rect; dr: number; dc: number }) {
    const changes: FullChange[] = [];
    for (const { r, c, v, style } of cells) {
      const ch: FullChange = { r, c };
      let any = false;
      if (v !== undefined) { const before = this.raw(r, c); if (before !== v) { ch.vb = before; ch.va = v; any = true; } }
      if (style !== undefined) { const before = this.styleId(r, c); if (before !== style) { ch.sb = before; ch.sa = style; any = true; } }
      if (any) changes.push(ch);
    }
    if (!changes.length) return;
    const remeasure = () => this.remeasure(changes.filter((ch) =>
      ch.sa !== undefined || this.styleId(ch.r, ch.c) !== 0 || ch.va?.includes("\n") || ch.vb?.includes("\n")).map((ch) => ch.r));
    const grown = this.growth();
    let fx: CellChange[] = [];
    this.push({
      label,
      selBefore: { ...this.sel },
      selAfter,
      run: () => {
        grown.begin();
        for (const ch of changes) {
          if (ch.va !== undefined) this.put(ch.r, ch.c, ch.va);
          if (ch.sa !== undefined) this.putStyle(ch.r, ch.c, ch.sa);
        }
        grown.end();
        if (moved) fx = this.moveRefs(moved.from, moved.dr, moved.dc);
        remeasure();
      },
      undo: () => {
        if (fx.length) { this.restore(fx); fx = []; }
        for (let i = changes.length - 1; i >= 0; i--) {
          const ch = changes[i];
          if (ch.vb !== undefined) this.put(ch.r, ch.c, ch.vb);
          if (ch.sb !== undefined) this.putStyle(ch.r, ch.c, ch.sb);
        }
        grown.shrink();
        remeasure();
      },
    });
  }

  /**
   * Record a change to the floating objects as one undo step. `before` is a
   * snapshot taken before the change; the current list is the "after".
   */
  commitObjects(before: SheetObject[], label = "Edit object") {
    const after = cloneObjects(this.objects);
    if (JSON.stringify(after) === JSON.stringify(before)) return;
    const b = cloneObjects(before);
    // Objects are changed in place before this is called, but push() takes
    // its own snapshot of the objects as the step's "before" (so row inserts
    // can put them back). Rewind first, so that snapshot is the real before
    // and run() makes the change. Otherwise undo restored the changed state.
    this.objects = cloneObjects(before);
    this.push({
      label,
      selBefore: { ...this.sel },
      run: () => { this.objects = cloneObjects(after); },
      undo: () => { this.objects = cloneObjects(b); },
    });
  }

  snapshotObjects(): SheetObject[] { return cloneObjects(this.objects); }

  /** Add, change or remove defined names (file-wide) as one undo step on this sheet. */
  changeNames(mutate: (names: Map<string, { name: string; ref: string }>) => void, label = "Name a range") {
    let first = true;
    this.push({
      label,
      selBefore: { ...this.sel },
      // `push` records the names before and after, and swaps them on undo/redo.
      run: () => { if (first) { first = false; mutate(this.book.names); this.book.recalcAll(); } },
      undo: () => {},
    });
  }

  /**
   * Rename a defined name (and/or point it elsewhere), updating every
   * formula in the file that uses it, as one undo step.
   */
  renameName(oldName: string, name: string, ref: string) {
    const oldKey = oldName.toUpperCase();
    const edits: { doc: Doc; row: string[]; c: number; was: string; now: string }[] = [];
    if (oldKey !== name.toUpperCase()) {
      for (const doc of this.book.sheets) for (const row of doc.rows) for (let c = 0; c < row.length; c++) {
        const v = row[c];
        if (v.charCodeAt(0) !== 61) continue;
        const nv = renameNameInFormula(v, oldName, name);
        if (nv !== v) edits.push({ doc, row, c, was: v, now: nv });
      }
    }
    const apply = (forward: boolean) => {
      for (const e of edits) e.row[e.c] = forward ? e.now : e.was;
      for (const doc of new Set(edits.map((e) => e.doc))) { doc.engine.structureChanged(); doc.version++; }
    };
    let first = true;
    this.push({
      label: "Rename range",
      selBefore: { ...this.sel },
      run: () => {
        apply(true);
        if (first) { first = false; this.book.names.delete(oldKey); this.book.names.set(name.toUpperCase(), { name, ref }); this.book.recalcAll(); }
      },
      undo: () => apply(false),
    });
  }

  /** Record a change to column widths (made live, e.g. by dragging) as one undo step. */
  commitWidths(before: Map<number, number>, label = "Resize columns") {
    const after = new Map(this.widths);
    if (after.size === before.size && [...after].every(([k, v]) => before.get(k) === v)) return;
    const b = new Map(before);
    const set = (m: Map<number, number>) => { this.widths = new Map(m); this.remeasureAll(); };
    this.push({ label, selBefore: { ...this.sel }, run: () => set(after), undo: () => set(b) });
  }

  /** Hide or show columns as one undo step. */
  setColumnsHidden(cols: number[] | "all", hide: boolean) {
    const before = new Set(this.hidden);
    const after = new Set(this.hidden);
    if (cols === "all") after.clear(); else for (const c of cols) { if (hide) after.add(c); else after.delete(c); }
    if (after.size === before.size && [...after].every((c) => before.has(c))) return;
    this.push({
      label: hide ? "Hide columns" : "Unhide columns",
      selBefore: { ...this.sel },
      run: () => { this.hidden = new Set(after); this.version++; },
      undo: () => { this.hidden = new Set(before); this.version++; },
    });
  }

  /** Store image data, returning its id (the same data gets the same id). */
  addImage(url: string): string {
    for (const [id, u] of this.images) if (u === url) return id;
    const id = newId();
    this.images.set(id, url);
    return id;
  }

  /* ----------------------------- formatting ----------------------------- */

  styleId(r: number, c: number): number {
    const row = this.rows[r];
    if (!row) return 0;
    const st = this.rowStyles.get(row);
    return st ? st[c] ?? 0 : 0;
  }

  style(r: number, c: number): Style {
    return this.styles[this.styleId(r, c)] ?? NO_STYLE;
  }

  /** The style's id in this sheet's table (adding it if new). */
  intern(s: Style): number {
    if (isEmptyStyle(s)) return 0;
    const k = styleKey(s);
    let id = this.styleIds.get(k);
    if (id === undefined) {
      id = this.styles.length;
      this.styles.push(JSON.parse(k));
      this.styleIds.set(k, id);
    }
    return id;
  }

  /** Change formatting of the given data cells with `patch`, as one undo step. */
  format(cells: { r: number; c: number }[], patch: (s: Style) => Style, label = "Format") {
    const cache = new Map<number, number>();
    const sets: CellSet[] = [];
    for (const { r, c } of cells) {
      const cur = this.styleId(r, c);
      let next = cache.get(cur);
      if (next === undefined) {
        const p = patch({ ...this.styles[cur] });
        for (const k of Object.keys(p) as (keyof Style)[]) if (p[k] === undefined) delete p[k];
        next = this.intern(p);
        cache.set(cur, next);
      }
      sets.push({ r, c, style: next });
    }
    this.setCells(sets, label);
  }

  hasFormatting(): boolean {
    if (this.objects.length) return true;
    for (const row of this.rows) { const st = this.rowStyles.get(row); if (st && st.some((x) => x)) return true; }
    return false;
  }

  private putStyle(r: number, c: number, id: number) {
    while (this.rows.length <= r) this.rows.push([]);
    const row = this.rows[r];
    let st = this.rowStyles.get(row);
    if (!st) { if (!id) return; st = []; this.rowStyles.set(row, st); }
    while (st.length < c) st.push(0);
    st[c] = id;
  }

  /** Style ids for a row (read-only use), if it has any. */
  rowStyleArray(r: number): number[] | undefined {
    const row = this.rows[r];
    return row ? this.rowStyles.get(row) : undefined;
  }

  setRowStyleArray(r: number, st: number[]) {
    while (this.rows.length <= r) this.rows.push([]);
    this.rowStyles.set(this.rows[r], st);
  }

  /** Height of a data row in unzoomed px (0 = default). */
  rowHeight(r: number): number {
    const row = this.rows[r];
    return row ? this.manualHeights.get(row) ?? this.rowHeights.get(row) ?? 0 : 0;
  }

  /** A hand-set height, if any. */
  manualHeight(r: number): number | undefined {
    const row = this.rows[r];
    return row ? this.manualHeights.get(row) : undefined;
  }

  /**
   * Rows a step adds at the end of the sheet (typing below the data, say).
   * Formatting, heights and hidden flags are keyed by the row itself, so when
   * the step is redone it must add back the very same rows, not new ones, or
   * later steps (redone after it) would change rows that are no longer there.
   * Call begin() and end() around the change in the step's run().
   */
  private growth() {
    let start = -1;
    let added: string[][] = [];
    return {
      begin: () => {
        if (start < 0) { start = this.rows.length; return; }
        // Redo: put back the rows added the first time, where they were.
        if (this.rows.length < start) return;
        for (let k = this.rows.length - start; k < added.length; k++) this.rows.push(added[k]);
      },
      end: () => { if (!added.length && this.rows.length > start) added = this.rows.slice(start); },
      /** Undo: take the added rows away again, if they're still the last ones. */
      shrink: () => {
        if (start < 0 || !added.length || this.rows.length !== start + added.length) return;
        if (added.every((row, k) => this.rows[start + k] === row)) this.rows = this.rows.slice(0, start);
      },
    };
  }

  private putManual(row: string[], h: number | undefined) {
    const had = this.manualHeights.has(row);
    if (h === undefined) { if (had) { this.manualHeights.delete(row); this.manualCount--; } }
    else { if (!had) this.manualCount++; this.manualHeights.set(row, h); }
  }

  /** Set (or with null, clear) the height of some data rows, as one undo step. */
  setRowHeights(rows: number[], h: number | null, label = "Resize rows") {
    const last = maxOf(rows, -1);
    const grown = this.growth();
    let targets: string[][] = [];
    let before: (number | undefined)[] = [];
    this.push({
      label,
      selBefore: { ...this.sel },
      run: () => {
        grown.begin();
        while (this.rows.length <= last) this.rows.push(new Array(this.cols).fill(""));
        grown.end();
        if (!targets.length) { targets = rows.map((r) => this.rows[r]); before = targets.map((row) => this.manualHeights.get(row)); }
        for (const row of targets) this.putManual(row, h ?? undefined);
        this.version++;
      },
      undo: () => { targets.forEach((row, i) => this.putManual(row, before[i])); grown.shrink(); this.version++; },
    });
  }

  /** Hide or show data rows, as one undo step. */
  setRowsHidden(rows: number[] | "all", hide: boolean) {
    const targets = rows === "all" ? [...this.hiddenRows] : rows.map((r) => this.rows[r]).filter(Boolean);
    const was = targets.map((row) => this.hiddenRows.has(row));
    const apply = (on: (i: number) => boolean) => {
      targets.forEach((row, i) => { if (on(i)) this.hiddenRows.add(row); else this.hiddenRows.delete(row); });
      this.refreshView();
      this.version++;
    };
    this.push({
      label: hide ? "Hide rows" : "Unhide rows",
      selBefore: { ...this.sel },
      run: () => apply(() => hide),
      undo: () => apply((i) => was[i]),
    });
  }

  /** For saving: hand-set heights and hidden rows, by row index. */
  rowMeta(): { heights: [number, number][]; hidden: number[] } {
    const heights: [number, number][] = [], hidden: number[] = [];
    if (!this.manualCount && !this.hiddenRows.size) return { heights, hidden };
    this.rows.forEach((row, r) => {
      const h = this.manualHeights.get(row);
      if (h !== undefined) heights.push([r, h]);
      if (this.hiddenRows.has(row)) hidden.push(r);
    });
    return { heights, hidden };
  }

  /** For loading (not undoable). */
  setRowMeta(heights: [number, number][], hidden: number[]) {
    for (const [r, h] of heights) if (this.rows[r]) this.putManual(this.rows[r], h);
    for (const r of hidden) if (this.rows[r]) this.hiddenRows.add(this.rows[r]);
    this.refreshView();
  }

  /** How many hidden rows are still part of the sheet. */
  hiddenRowCount(): number {
    if (!this.hiddenRows.size) return 0;
    let n = 0;
    for (const row of this.rows) if (this.hiddenRows.has(row)) n++;
    return n;
  }

  /** Re-measure rows whose content or formatting changed. */
  remeasure(rows: Iterable<number>) {
    if (!this.measureRow) return;
    for (const r of new Set(rows)) {
      const row = this.rows[r];
      if (!row) continue;
      const h = this.measureRow(r);
      const had = this.rowHeights.has(row);
      if (h > 0) { if (!had) this.tallRows++; this.rowHeights.set(row, h); }
      else if (had) { this.tallRows--; this.rowHeights.delete(row); }
    }
  }

  /** Re-measure every formatted row (after a column resize or on load). */
  remeasureAll() {
    const rows: number[] = [];
    for (let r = 0; r < this.rows.length; r++) {
      const row = this.rows[r];
      if (this.rowStyles.has(row) || row.some((v) => v.includes("\n"))) rows.push(r);
    }
    this.remeasure(rows);
    this.version++;
  }

  /* ------------------------------- merges ------------------------------- */

  /** The merged range containing a data cell, if any. */
  mergeAt(r: number, c: number): Rect | null {
    for (const m of this.merges) if (r >= m.r0 && r <= m.r1 && c >= m.c0 && c <= m.c1) return m;
    return null;
  }

  /** Merge a data range: keeps the top-left value, clears the rest. */
  merge(rect: Rect) {
    if (rect.r0 === rect.r1 && rect.c0 === rect.c1) return;
    const cleared: { r: number; c: number; v: string }[] = [];
    for (let r = rect.r0; r <= rect.r1; r++) for (let c = rect.c0; c <= rect.c1; c++) {
      if (r === rect.r0 && c === rect.c0) continue;
      const v = this.raw(r, c);
      if (v !== "") cleared.push({ r, c, v });
    }
    this.push({
      label: "Merge cells",
      selBefore: { ...this.sel },
      run: () => {
        this.merges = this.merges.filter((m) => !overlaps(m, rect));
        this.merges.push({ ...rect });
        for (const { r, c } of cleared) this.put(r, c, "");
      },
      undo: () => { for (const { r, c, v } of cleared) this.put(r, c, v); },
    });
  }

  /** Remove merges that touch a data range. */
  unmerge(rect: Rect) {
    if (!this.merges.some((m) => overlaps(m, rect))) return;
    this.push({
      label: "Unmerge cells",
      selBefore: { ...this.sel },
      run: () => { this.merges = this.merges.filter((m) => !overlaps(m, rect)); },
      undo: () => {},
    });
  }

  /** Re-map merges through a row/column index change (kept → new index, removed → -1). */
  private remapMerges(axis: "row" | "col", map: (i: number) => number) {
    const out: Rect[] = [];
    for (const m of this.merges) {
      const a0 = axis === "row" ? m.r0 : m.c0, a1 = axis === "row" ? m.r1 : m.c1;
      let n0 = -1, n1 = -1;
      for (let i = a0; i <= a1; i++) { const j = map(i); if (j >= 0) { if (n0 < 0) n0 = j; n1 = j; } }
      if (n0 < 0) continue;
      const nm = axis === "row" ? { ...m, r0: n0, r1: n1 } : { ...m, c0: n0, c1: n1 };
      if (nm.r0 === nm.r1 && nm.c0 === nm.c1) continue;
      out.push(nm);
    }
    this.merges = out;
  }

  /** Rewrite formulas after a structural change; returns what changed. */
  private shiftFormulas(axis: "row" | "col", at: number, delta: number): CellChange[] {
    this.shiftObjects(axis, at, delta);
    this.engine.structureChanged();
    const out: CellChange[] = [];
    const rows = this.rows;
    const local = { local: true, sheet: this.sheetName };
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      for (let c = 0; c < row.length; c++) {
        const v = row[c];
        if (v.charCodeAt(0) !== 61) continue;
        const nv = shiftFormula(v, axis, at, delta, local);
        if (nv !== v) { out.push({ r, c, before: v, after: nv }); row[c] = nv; }
      }
    }
    // References from other sheets (Sheet1!B4) and defined names follow too.
    this.forOtherFormulas((doc, r, c, v) => {
      const nv = shiftFormula(v, axis, at, delta, { local: false, sheet: this.sheetName });
      if (nv !== v) { out.push({ r, c, before: v, after: nv, doc }); doc.rows[r][c] = nv; }
    });
    this.book.rewriteNames((ref) => shiftFormula("=" + ref, axis, at, delta, { local: false, sheet: this.sheetName }).slice(1));
    return out;
  }

  /** Point references into a moved block at its new place, on every sheet and in names. */
  private moveRefs(from: Rect, dr: number, dc: number): CellChange[] {
    const out: CellChange[] = [];
    const local = { local: true, sheet: this.sheetName };
    this.rows.forEach((row, r) => {
      for (let c = 0; c < row.length; c++) {
        const v = row[c];
        if (v.charCodeAt(0) !== 61) continue;
        const nv = moveRefsFormula(v, from, dr, dc, local);
        if (nv !== v) { out.push({ r, c, before: v, after: nv }); row[c] = nv; }
      }
    });
    this.forOtherFormulas((doc, r, c, v) => {
      const nv = moveRefsFormula(v, from, dr, dc, { local: false, sheet: this.sheetName });
      if (nv !== v) { out.push({ r, c, before: v, after: nv, doc }); doc.rows[r][c] = nv; }
    });
    this.book.rewriteNames((ref) => moveRefsFormula("=" + ref, from, dr, dc, { local: false, sheet: this.sheetName }).slice(1));
    this.engine.structureChanged();
    return out;
  }

  /** Visit formulas on the other sheets that mention a sheet name. */
  private forOtherFormulas(f: (doc: Doc, r: number, c: number, v: string) => void) {
    for (const doc of this.book.sheets) {
      if (doc === this) continue;
      let touched = false;
      for (let r = 0; r < doc.rows.length; r++) {
        const row = doc.rows[r];
        for (let c = 0; c < row.length; c++) {
          const v = row[c];
          if (v.charCodeAt(0) === 61 && v.includes("!")) { const before = row[c]; f(doc, r, c, v); if (row[c] !== before) touched = true; }
        }
      }
      if (touched) { doc.engine.structureChanged(); doc.version++; }
    }
  }

  /* --------------------------- moving rows / columns --------------------------- */

  /** Where index i ends up when the block [from, from+n) is moved to start at `to`. */
  static movedIndex(i: number, from: number, n: number, to: number): number {
    if (i >= from && i < from + n) return to + (i - from);
    let j = i >= from + n ? i - n : i;
    if (j >= to) j += n;
    return j;
  }

  /** Can this block move without splitting a merged cell? */
  canMove(axis: "row" | "col", from: number, n: number, to: number): boolean {
    const lo = Math.min(from, to), hi = Math.max(from + n, to + n) - 1;
    return !this.merges.some((m) => {
      const a = axis === "col" ? m.c0 : m.r0, b = axis === "col" ? m.c1 : m.r1;
      return b >= lo && a <= hi;
    }) && !(axis === "row" && this.isFiltered());
  }

  /** Reorder columns/rows in place (no undo; see moveBlock). */
  applyMove(axis: "row" | "col", from: number, n: number, to: number) {
    if (from === to || n <= 0) return;
    const map = (i: number) => Doc.movedIndex(i, from, n, to);
    const end = Math.max(from, to) + n;
    if (axis === "col") {
      let longest = 0;
      for (const row of this.rows) {
        if (row.length > Math.min(from, to)) {
          while (row.length < end) row.push("");
          longest = Math.max(longest, row.length);
          const block = row.splice(from, n);
          row.splice(to, 0, ...block);
        }
        const st = this.rowStyles.get(row);
        if (st && st.length > Math.min(from, to)) {
          while (st.length < end) st.push(0);
          const b = st.splice(from, n);
          st.splice(to, 0, ...b);
        }
      }
      this.cols = Math.max(this.cols, longest);
      this.widths = new Map([...this.widths].map(([k, v]) => [map(k), v]));
      this.hidden = new Set([...this.hidden].map(map));
      this.filters = new Map([...this.filters].map(([k, v]) => [map(k), v]));
      this.conds = new Map([...this.conds].map(([k, v]) => [map(k), v]));
    } else {
      // A new array: undo steps keep the old one, so it mustn't change under them.
      const rows = this.rows.slice();
      while (rows.length < end) rows.push(new Array(this.cols).fill(""));
      const block = rows.splice(from, n);
      this.rows = [...rows.slice(0, to), ...block, ...rows.slice(to)];
    }
    const local = { local: true, sheet: this.sheetName };
    for (const row of this.rows) for (let c = 0; c < row.length; c++) {
      const v = row[c];
      if (v.charCodeAt(0) === 61) row[c] = remapFormula(v, axis, map, local);
    }
    this.forOtherFormulas((doc, r, c, v) => { doc.rows[r][c] = remapFormula(v, axis, map, { local: false, sheet: this.sheetName }); });
    this.book.rewriteNames((ref) => remapFormula("=" + ref, axis, map, { local: false, sheet: this.sheetName }).slice(1));
    this.engine.structureChanged();
    for (const o of this.objects) {
      if (axis === "col") o.c = map(o.c); else o.r = map(o.r);
      if (o.kind === "chart") o.range = remapFormula("=" + o.range, axis, map).slice(1);
    }
    this.refreshView();
    this.changed();
  }

  /** Record a move that has already been shown live (state is back at the start). */
  moveBlock(axis: "row" | "col", from: number, n: number, to: number, selAfter: Sel) {
    if (from === to) return;
    const grown = this.growth();
    this.push({
      label: axis === "col" ? "Move columns" : "Move rows",
      selBefore: { ...this.sel },
      selAfter,
      run: () => {
        // Moving rows past the end adds empty rows: the same ones each time it's redone.
        if (axis === "row") {
          grown.begin();
          while (this.rows.length < Math.max(from, to) + n) this.rows.push(new Array(this.cols).fill(""));
          grown.end();
        }
        this.applyMove(axis, from, n, to);
      },
      undo: () => { this.applyMove(axis, to, n, from); if (axis === "row") grown.shrink(); },
    });
  }

  /** Objects below/right of inserted or deleted rows/columns move with the cells; chart ranges follow. */
  private shiftObjects(axis: "row" | "col", at: number, delta: number) {
    for (const o of this.objects) {
      const k = axis === "row" ? "r" : "c";
      if (delta > 0 && o[k] >= at) o[k] += delta;
      else if (delta < 0 && o[k] >= at) {
        if (o[k] < at - delta) { o[k] = at; if (axis === "row") o.dy = 0; else o.dx = 0; }
        else o[k] += delta;
      }
      if (o.kind === "chart") {
        const next = shiftFormula("=" + o.range, axis, at, delta).slice(1);
        if (!next.includes("#")) o.range = next;
      }
    }
  }

  private restore(changes: CellChange[]) {
    for (let i = changes.length - 1; i >= 0; i--) {
      const ch = changes[i];
      (ch.doc ?? this).rows[ch.r][ch.c] = ch.before;
      if (ch.doc) { ch.doc.engine.structureChanged(); ch.doc.version++; }
    }
    this.engine.structureChanged();
  }

  /** Insert n rows at `at`; with `like`, they take that row's formatting and height (as in Sheets). */
  insertRows(at: number, n: number, like?: number) {
    let before: string[][] = [];
    let fx: CellChange[] = [];
    // Made once and reused on redo: formatting, heights and hidden rows are
    // keyed by the row itself, so later steps (redone after this) must find
    // the very same rows again.
    let fresh: string[][] | null = null;
    let padding: string[][] | null = null;
    // Below the data with nothing to copy, the sheet just gets longer: no rows
    // are added, so undo mustn't take any away.
    let inserted: boolean | null = null; // decided on the first run, the same on redo
    let oldGridRows = 0;
    let oldMerges: Rect[] = [];
    this.push({
      label: "Insert rows",
      selBefore: { ...this.sel },
      run: () => {
        before = this.rows;
        oldGridRows = this.gridRows;
        oldMerges = this.merges;
        this.gridRows = Math.max(this.gridRows, this.rows.length) + n;
        const src = like !== undefined ? this.rows[like] : undefined;
        const srcStyle = src ? this.rowStyles.get(src) : undefined;
        const srcHeight = src ? this.manualHeights.get(src) : undefined;
        inserted ??= !(at >= this.rows.length && !srcStyle && srcHeight === undefined);
        if (!inserted) {
          // Formulas pointing below here still move down with the rows.
          fx = this.shiftFormulas("row", at, n);
          this.merges = this.merges.map((m) => m.r0 >= at ? { ...m, r0: m.r0 + n, r1: m.r1 + n } : m);
          return;
        }
        if (at > this.rows.length) {
          padding ??= Array.from({ length: at - this.rows.length }, () => [] as string[]);
          this.rows = [...this.rows, ...padding];
        }
        if (!fresh) {
          fresh = [];
          for (let i = 0; i < n; i++) {
            const row: string[] = [];
            if (srcStyle?.some(Boolean)) this.rowStyles.set(row, [...srcStyle]);
            if (srcHeight !== undefined) this.putManual(row, srcHeight);
            fresh.push(row);
          }
        }
        this.rows = [...this.rows.slice(0, at), ...fresh, ...this.rows.slice(at)];
        this.keepRows = Math.max(this.keepRows, 0) + n;
        fx = this.shiftFormulas("row", at, n);
        this.merges = this.merges.map((m) => m.r0 >= at ? { ...m, r0: m.r0 + n, r1: m.r1 + n } : m.r1 >= at ? { ...m, r1: m.r1 + n } : m);
        this.refreshView();
      },
      undo: () => {
        this.restore(fx);
        this.gridRows = oldGridRows;
        this.merges = oldMerges;
        if (inserted) { this.rows = before; this.keepRows -= n; this.recountHeights(); }
        this.refreshView();
      },
    });
  }

  /** Delete data rows (any order, may be non-contiguous). */
  deleteRows(dataRows: number[]) {
    const all = new Set(dataRows);
    if (!all.size) return;
    const idx = [...all].filter((r) => r < this.rows.length).sort((a, b) => b - a);
    let before: string[][] = [];
    let fx: CellChange[] = [];
    this.push({
      label: "Delete rows",
      selBefore: { ...this.sel },
      run: () => {
        before = this.rows;
        // The sheet loses these rows even if they were empty.
        this.gridRows = Math.max(1, Math.max(this.gridRows, this.rows.length) - all.size);
        const drop = new Set(idx);
        this.rows = this.rows.filter((_, i) => !drop.has(i));
        const asc = [...idx].reverse();
        this.remapMerges("row", (i) => {
          if (drop.has(i)) return -1;
          let lo = 0, hi = asc.length; // count deleted rows below i
          while (lo < hi) { const m = (lo + hi) >> 1; if (asc[m] < i) lo = m + 1; else hi = m; }
          return i - lo;
        });
        this.keepRows = Math.max(0, this.keepRows - idx.length);
        this.recountHeights();
        // Shift formula refs one contiguous block at a time, from the bottom up.
        fx = [];
        let i = 0;
        while (i < idx.length) {
          let j = i;
          while (j + 1 < idx.length && idx[j + 1] === idx[j] - 1) j++;
          const start = idx[j];
          const count = j - i + 1;
          pushAll(fx, this.shiftFormulas("row", start, -count));
          i = j + 1;
        }
        this.refreshView();
      },
      undo: () => { this.restore(fx); this.rows = before; this.keepRows += idx.length; this.recountHeights(); this.refreshView(); },
    });
  }

  /**
   * Recount the rows with their own height (wrapped text, or set by hand)
   * after rows were removed: the counts are kept per row, and while either is
   * above zero the grid takes its slower path for rows of different heights.
   */
  private recountHeights() {
    let tall = 0, manual = 0;
    for (const row of this.rows) {
      if (this.rowHeights.has(row)) tall++;
      if (this.manualHeights.has(row)) manual++;
    }
    this.tallRows = tall;
    this.manualCount = manual;
  }

  /** Insert n columns at `at`; with `like`, they take that column's formatting and width. */
  insertCols(at: number, n: number, like?: number) {
    let fx: CellChange[] = [];
    let oldCols = 0;
    let oldKeep = 0;
    let oldMeta: [Map<number, number>, Set<number>, Map<number, Set<string>>, Map<number, FilterCond>] | null = null;
    const shiftMeta = () => {
      this.widths = shiftMap(this.widths, at, n);
      this.hidden = shiftSet(this.hidden, at, n);
      this.filters = shiftMap(this.filters, at, n);
      this.conds = shiftMap(this.conds, at, n);
    };
    this.push({
      label: "Insert columns",
      selBefore: { ...this.sel },
      run: () => {
        oldCols = this.cols;
        oldKeep = this.keepCols;
        // Kept whole, so undo puts widths back exactly (shifting them back
        // would let the copied widths land on the column to the left).
        oldMeta = [this.widths, this.hidden, this.filters, this.conds];
        this.gridCols = Math.max(this.gridCols, this.cols) + n;
        const blanks = new Array<string>(n).fill("");
        const zeros = new Array<number>(n).fill(0);
        for (const row of this.rows) {
          if (row.length > at) row.splice(at, 0, ...blanks);
          const st = this.rowStyles.get(row);
          if (st && st.length > at) st.splice(at, 0, ...zeros);
        }
        if (this.cols > at || at < this.keepCols) this.cols += n;
        this.keepCols = Math.max(this.keepCols, at) + n;
        shiftMeta();
        if (like !== undefined) {
          const src = like >= at ? like + n : like;
          for (const row of this.rows) {
            const st = this.rowStyles.get(row);
            if (!st || !st[src]) continue;
            while (st.length < at + n) st.push(0);
            for (let k = 0; k < n; k++) st[at + k] = st[src];
          }
          const w = this.widths.get(src);
          if (w !== undefined) for (let k = 0; k < n; k++) this.widths.set(at + k, w);
        }
        fx = this.shiftFormulas("col", at, n);
        this.merges = this.merges.map((m) => m.c0 >= at ? { ...m, c0: m.c0 + n, c1: m.c1 + n } : m.c1 >= at ? { ...m, c1: m.c1 + n } : m);
      },
      undo: () => {
        this.restore(fx);
        for (const row of this.rows) {
          if (row.length > at) row.splice(at, n);
          const st = this.rowStyles.get(row);
          if (st && st.length > at) st.splice(at, n);
        }
        this.cols = oldCols;
        this.keepCols = oldKeep;
        if (oldMeta) [this.widths, this.hidden, this.filters, this.conds] = oldMeta;
      },
    });
  }

  deleteCols(at: number, n: number) {
    let removed: (string[] | null)[] = [];
    let removedSt: (number[] | null)[] = [];
    let fx: CellChange[] = [];
    let oldCols = 0;
    let oldKeep = 0;
    let oldMeta: [Map<number, number>, Set<number>, Map<number, Set<string>>, Map<number, FilterCond>] | null = null;
    this.push({
      label: "Delete columns",
      selBefore: { ...this.sel },
      run: () => {
        oldCols = this.cols;
        oldKeep = this.keepCols;
        this.gridCols = Math.max(1, Math.max(this.gridCols, this.cols) - n);
        oldMeta = [this.widths, this.hidden, this.filters, this.conds];
        removed = this.rows.map((row) => (row.length > at ? row.splice(at, n) : null));
        removedSt = this.rows.map((row) => { const st = this.rowStyles.get(row); return st && st.length > at ? st.splice(at, n) : null; });
        this.cols = Math.max(0, this.cols - Math.max(0, Math.min(n, this.cols - at)));
        this.keepCols = Math.max(0, this.keepCols - Math.max(0, Math.min(n, this.keepCols - at)));
        const drop = (k: number) => k >= at && k < at + n;
        this.widths = shiftMap(new Map([...this.widths].filter(([k]) => !drop(k))), at + n, -n);
        this.hidden = shiftSet(new Set([...this.hidden].filter((k) => !drop(k))), at + n, -n);
        this.filters = shiftMap(new Map([...this.filters].filter(([k]) => !drop(k))), at + n, -n);
        this.conds = shiftMap(new Map([...this.conds].filter(([k]) => !drop(k))), at + n, -n);
        fx = this.shiftFormulas("col", at, -n);
        this.remapMerges("col", (i) => (i < at ? i : i < at + n ? -1 : i - n));
        this.refreshView();
      },
      undo: () => {
        this.restore(fx);
        this.rows.forEach((row, i) => {
          const rm = removed[i]; if (rm) row.splice(at, 0, ...rm);
          const rs = removedSt[i]; if (rs) this.rowStyles.get(row)!.splice(at, 0, ...rs);
        });
        this.cols = oldCols;
        this.keepCols = oldKeep;
        if (oldMeta) [this.widths, this.hidden, this.filters, this.conds] = oldMeta;
      },
    });
  }

  /** Sort rows by a column. Numbers sort numerically, blanks always last. */
  /** Returns false (and does nothing) if merged cells span rows in the sorted area. */
  sortBy(col: number, desc: boolean): boolean {
    const start = this.frozenRows;
    if (this.rows.length - start < 2) return true;
    if (this.merges.some((m) => m.r1 >= start && m.r1 > m.r0)) return false;
    let before: string[][] = [];
    let edits: { row: string[]; c: number; was: string }[] = [];
    this.push({
      label: "Sort",
      selBefore: { ...this.sel },
      run: () => {
        before = this.rows;
        const body = this.rows.slice(start);
        const keys = body.map((row, i) => ({ row, from: i + start, ...sortKey(row[col] === undefined ? "" : row[col].charCodeAt(0) === 61 ? this.engine.display(i + start, col) : row[col]) }));
        keys.sort(sortCompare(desc));
        this.rows = [...this.rows.slice(0, start), ...keys.map((k) => k.row)];
        // Formulas move like copied cells: =F185-G185 that lands in row 2 becomes =F2-G2
        // (relative parts follow the row; $-anchored parts stay put), as in Excel and Sheets.
        edits = [];
        keys.forEach((k, j) => {
          const dr = j + start - k.from;
          if (!dr) return;
          const row = k.row;
          for (let c = 0; c < row.length; c++) {
            const v = row[c];
            if (v.charCodeAt(0) !== 61) continue;
            const nv = offsetFormula(v, dr, 0);
            if (nv !== v) { edits.push({ row, c, was: v }); row[c] = nv; }
          }
        });
        this.engine.structureChanged();
        // Single-row merges travel with their rows.
        if (this.merges.length) {
          const pos = new Map<string[], number>();
          this.rows.forEach((row, i) => pos.set(row, i));
          this.merges = this.merges.map((m) => {
            if (m.r0 < start) return m;
            const r = pos.get(before[m.r0]) ?? m.r0;
            return { ...m, r0: r, r1: r };
          });
        }
        this.refreshView();
      },
      undo: () => {
        for (const e of edits) e.row[e.c] = e.was;
        this.rows = before;
        this.engine.structureChanged();
      },
    });
    return true;
  }

  /**
   * Sort just the selected cells (data rows r0–r1, columns c0–c1) by one of
   * their columns, as one undo step. Cells outside the range stay where they
   * are. Returns false if merged cells are in the way.
   */
  sortRange(r0: number, r1: number, c0: number, c1: number, col: number, desc: boolean): boolean {
    if (r1 <= r0) return true;
    if (this.merges.some((m) => overlaps(m, { r0, c0, r1, c1 }))) return false;
    const items: { from: number; vals: string[]; styles: number[]; s: string; n: number; blank: boolean }[] = [];
    for (let r = r0; r <= r1; r++) {
      const vals: string[] = [], styles: number[] = [];
      for (let c = c0; c <= c1; c++) { vals.push(this.raw(r, c)); styles.push(this.styleId(r, c)); }
      const raw = this.raw(r, col);
      items.push({ from: r, vals, styles, ...sortKey(raw.charCodeAt(0) === 61 ? this.engine.display(r, col) : raw) });
    }
    items.sort(sortCompare(desc));
    const cells: CellSet[] = [];
    items.forEach((it, j) => {
      const to = r0 + j;
      it.vals.forEach((v, k) => cells.push({ r: to, c: c0 + k, v: offsetFormula(v, to - it.from, 0), style: it.styles[k] }));
    });
    this.setCells(cells, "Sort range");
    return true;
  }

  /** Freeze the first `rows` rows and `cols` columns. */
  setFrozen(rows: number, cols: number) {
    if (rows === this.frozenRows && cols === this.frozenCols) return;
    this.frozenRows = Math.max(0, rows);
    this.frozenCols = Math.max(0, cols);
    this.refreshView();
    this.markDirty();
  }

  /* ----------------------------- filters ----------------------------- */

  /** Is this column filtered (by values or a condition)? With no column: is any? */
  isFiltered(col?: number): boolean {
    return col === undefined ? this.filters.size + this.conds.size > 0 : this.filters.has(col) || this.conds.has(col);
  }

  /**
   * Filter a column: hide rows holding these values and/or show only rows
   * passing a condition. null/empty for both stops filtering it. One undo step.
   */
  setFilter(col: number, hiddenValues: Set<string> | null, cond: FilterCond | null = null) {
    const next = new Map(this.filters), nextConds = new Map(this.conds);
    if (hiddenValues && hiddenValues.size) next.set(col, new Set(hiddenValues));
    else next.delete(col);
    if (cond) nextConds.set(col, { ...cond });
    else nextConds.delete(col);
    this.changeFilters(next, nextConds, next.has(col) || nextConds.has(col) ? "Filter" : "Remove filter");
  }

  clearFilters() {
    if (!this.isFiltered()) return;
    this.changeFilters(new Map(), new Map(), "Clear filters");
  }

  private changeFilters(next: Map<number, Set<string>>, nextConds: Map<number, FilterCond>, label: string) {
    const before = this.filters, beforeConds = this.conds;
    const same = before.size === next.size && [...next].every(([k, v]) => {
      const b = before.get(k);
      return !!b && b.size === v.size && [...v].every((x) => b.has(x));
    }) && beforeConds.size === nextConds.size && [...nextConds].every(([k, v]) => {
      const b = beforeConds.get(k);
      return !!b && b.op === v.op && (b.a ?? "") === (v.a ?? "") && (b.b ?? "") === (v.b ?? "");
    });
    if (same) return;
    this.push({
      label,
      selBefore: { ...this.sel },
      run: () => { this.filters = next; this.conds = nextConds; this.refreshView(); },
      undo: () => { this.filters = before; this.conds = beforeConds; this.refreshView(); },
    });
  }

  refreshView() {
    const hid = this.hiddenRows;
    if (!this.isFiltered() && !hid.size) { this.view = null; return; }
    const out: number[] = [];
    const start = this.frozenRows;
    for (let r = 0; r < start && r < this.rows.length; r++) if (!hid.has(this.rows[r])) out.push(r);
    const fs = [...this.filters];
    const cs = [...this.conds];
    outer: for (let r = start; r < this.rows.length; r++) {
      if (hid.size && hid.has(this.rows[r])) continue;
      for (const [c, hide] of fs) if (hide.has(this.display(r, c))) continue outer;
      for (const [c, cond] of cs) if (!condMatches(cond, this.display(r, c))) continue outer;
      out.push(r);
    }
    this.view = Int32Array.from(out);
  }

  /* ------------------------------ saving ----------------------------- */

  toText(asValues: boolean, fmt: { delim?: Delimiter; eol?: LineEnding } = {}): string {
    // Trim empty rows/columns that only exist because someone typed then cleared.
    let rowCount = this.rows.length;
    while (rowCount > this.keepRows && this.rows[rowCount - 1].every((v) => v === "")) rowCount--;
    let colCount = this.cols;
    while (colCount > this.keepCols && colCount > 0) {
      const c = colCount - 1;
      let empty = true;
      for (let r = 0; r < rowCount; r++) if (this.raw(r, c) !== "") { empty = false; break; }
      if (!empty) break;
      colCount--;
    }
    // Text that merely starts with "=" ("=== Totals ===", "=Notes") isn't a
    // working formula, and an error isn't a result worth keeping: write
    // either back as it was, not as #ERROR! / #NAME?.
    const get = asValues
      ? (r: number, c: number) => {
        const raw = this.raw(r, c);
        if (raw.charCodeAt(0) !== 61) return this.display(r, c); // includes results spilled into empty cells
        return this.engine.isNotAFormula(raw) || isErr(this.engine.value(r, c)) ? raw : this.display(r, c);
      }
      : (r: number, c: number) => this.raw(r, c);
    const width = (r: number) => (this.shortRows.has(this.rows[r]) ? this.rows[r].length : colCount);
    return serialize(rowCount, colCount, get, fmt.delim ?? this.delim, fmt.eol ?? this.eol, this.trailingNewline, width);
  }

  /** Call after loading a CSV: notes how the file was laid out, so saving it changes nothing else. */
  csvLoaded() {
    this.markShortRows();
    // Cells that start with "=" in the file are kept as written, never replaced by results.
    this.saveFormulasAs = this.rows.some((row) => row.some((v) => v.charCodeAt(0) === 61)) ? "formulas" : null;
  }

  /** Note which rows are shorter than the widest one. */
  markShortRows() {
    this.shortRows = new WeakSet();
    for (const row of this.rows) if (row.length < this.cols) this.shortRows.add(row);
  }

  /** Load parsed rows (from a file). Not undoable. */
  load(rows: string[][]) {
    this.rows = rows;
    this.rowStyles = new WeakMap();
    this.rowHeights = new WeakMap();
    this.tallRows = 0;
    this.manualHeights = new WeakMap();
    this.manualCount = 0;
    this.hiddenRows = new Set();
    this.shortRows = new WeakSet();
    this.styles = [NO_STYLE];
    this.styleIds = new Map([["{}", 0]]);
    this.merges = [];
    let cols = 0;
    for (const row of rows) if (row.length > cols) cols = row.length;
    this.cols = cols;
    this.gridRows = Math.max(1000, rows.length + 100);
    this.gridCols = Math.max(26, cols);
    this.keepRows = rows.length;
    this.keepCols = cols;
    // New contents: earlier steps on this sheet no longer apply.
    this.book.forget(this);
    this.engine.structureChanged();
    this.changed();
  }
}

/** How a cell sorts: blanks last, then numbers (and dates) before text. */
function sortKey(disp: string): { s: string; n: number; blank: boolean } {
  let n = parseNum(disp);
  if (Number.isNaN(n)) n = textSerial(disp) ?? NaN; // dates and times sort by their serial
  return { s: disp, n, blank: disp === "" };
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
function sortCompare(desc: boolean) {
  const dir = desc ? -1 : 1;
  return (a: { s: string; n: number; blank: boolean }, b: { s: string; n: number; blank: boolean }) => {
    if (a.blank !== b.blank) return a.blank ? 1 : -1;
    const an = !Number.isNaN(a.n), bn = !Number.isNaN(b.n);
    if (an && bn) return (a.n - b.n) * dir;
    if (an !== bn) return (an ? -1 : 1) * dir; // numbers before text (ascending)
    return collator.compare(a.s, b.s) * dir;
  };
}

function sameNames(a: Map<string, { name: string; ref: string }>, b: Map<string, { name: string; ref: string }>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) { const w = b.get(k); if (!w || w.name !== v.name || w.ref !== v.ref) return false; }
  return true;
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.r0 <= b.r1 && b.r0 <= a.r1 && a.c0 <= b.c1 && b.c0 <= a.c1;
}

function shiftMap<V>(m: Map<number, V>, at: number, delta: number): Map<number, V> {
  const out = new Map<number, V>();
  for (const [k, v] of m) out.set(k >= at ? k + delta : k, v);
  return out;
}

function shiftSet(s: Set<number>, at: number, delta: number): Set<number> {
  const out = new Set<number>();
  for (const k of s) out.add(k >= at ? k + delta : k);
  return out;
}


/** A file: one or more sheets, plus the file's name and location. */
/**
 * A Bento Pages document's contents (pagemodel.ts). Kept as an interface so
 * the sheet model doesn't depend on the text editor.
 */
export interface PageContent {
  /** Bumped on every change; equal to savedVersion when nothing is unsaved. */
  version: number;
  savedVersion: number;
  toJSON(): unknown;
}

export class Book {
  /** Stable id for this open file (names its crash-recovery copy). */
  id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  name: string;
  path: string | null;
  source: import("./native").FileRef | null = null;
  /**
   * Bento Sheets or Bento Pages. A page file still has one (empty, unused)
   * sheet, so code that expects a sheet behind every tab keeps working.
   */
  kind: "sheet" | "page" = "sheet";
  /** A page file's contents; null for sheets. */
  page: PageContent | null = null;
  /** How big the file was when last read or saved (for the tab's hover card). */
  bytes: number | null = null;
  sheets: Doc[] = [];
  current = 0;
  /** Defined names, by upper-case name: e.g. SALES → Sheet1!$B$2:$B$40. */
  names = new Map<string, { name: string; ref: string }>();

  /* ------------------------------ undo history ------------------------------ */
  // One history for the whole file: edits on one sheet can change formulas on
  // others, so undoing them one sheet at a time could undo things out of order.

  private undoStack: Step[] = [];
  private redoStack: Step[] = [];
  /** The step the file was last saved at (null: before any step). */
  private savedAt: Step | null = null;
  /** Changed in a way that isn't in the history (e.g. a recovered copy). */
  private dirtyOverride = false;
  /** Bumped on every step, undo and redo (part of `token`). */
  private historyVersion = 0;
  /** Steps made inside transaction(), to be recorded as one. */
  private group: Step[] | null = null;

  /** Add a step that has already been carried out. */
  record(step: Step) {
    this.historyVersion++;
    if (this.group) { this.group.push(step); return; }
    this.undoStack.push(step);
    if (this.undoStack.length > MAX_UNDO) {
      const dropped = this.undoStack.shift();
      if (dropped === this.savedAt) this.dirtyOverride = true;
    }
    this.redoStack = [];
  }

  /** Run `fn`, recording every step it makes as one undo step. */
  transaction(label: string, fn: () => void) {
    if (this.group) { fn(); return; } // already in one
    const group: Step[] = [];
    this.group = group;
    try { fn(); } finally { this.group = null; }
    if (!group.length) return;
    if (group.length === 1) { this.record(group[0]); return; }
    const first = group[0], last = group[group.length - 1];
    this.record({
      label,
      doc: first.doc,
      selBefore: first.selBefore,
      selAfter: last.selAfter ?? last.selBefore,
      run: () => { for (const st of group) st.run(); },
      undo: () => { for (let i = group.length - 1; i >= 0; i--) group[i].undo(); },
    });
  }

  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
  /** How many steps can be undone (for tests). */
  get historyLength() { return this.undoStack.length; }

  undo(): UndoResult | null {
    const step = this.undoStack.pop();
    if (!step) return null;
    step.undo();
    this.redoStack.push(step);
    this.historyVersion++;
    return this.shown(step.showOnUndo?.() ?? step.doc, step.doc ? step.selBefore ?? null : null);
  }

  redo(): UndoResult | null {
    const step = this.redoStack.pop();
    if (!step) return null;
    step.run();
    this.undoStack.push(step);
    this.historyVersion++;
    return this.shown(step.showOnRedo?.() ?? step.doc, step.doc ? step.selAfter ?? step.selBefore ?? null : null);
  }

  private shown(doc: Doc | null | undefined, sel: Sel | null): UndoResult {
    const d = doc && this.sheets.includes(doc) ? doc : this.sheet ?? this.sheets[0];
    return { doc: d, sel: d === doc ? sel : null };
  }

  /** A sheet's contents were replaced (loaded): drop the steps that changed it. */
  forget(doc: Doc) {
    const keep = (st: Step) => st.doc !== doc;
    if (this.undoStack.every(keep) && this.redoStack.every(keep)) return;
    const savedGone = this.savedAt !== null && !keep(this.savedAt);
    this.undoStack = this.undoStack.filter(keep);
    this.redoStack = this.redoStack.filter(keep);
    if (savedGone) this.dirtyOverride = true;
  }

  /** Rewrite every defined name's reference. */
  rewriteNames(f: (ref: string) => string) {
    for (const [k, v] of this.names) {
      const next = f(v.ref);
      if (next !== v.ref) this.names.set(k, { ...v, ref: next });
    }
  }

  /* --------------------------- sheets (undoable) --------------------------- */

  /** A file-level step: changes to the list of sheets, their names and tabs. */
  private sheetStep(label: string, run: () => void, undo: () => void, show: { undo?: () => Doc | undefined; redo?: () => Doc | undefined } = {}) {
    const after = () => { this.recalcAll(); };
    run();
    after();
    this.record({ label, doc: null, run: () => { run(); after(); }, undo: () => { undo(); after(); }, showOnUndo: show.undo, showOnRedo: show.redo });
  }

  /** Add a sheet at `at` (it becomes the current sheet). */
  addSheet(doc: Doc, at: number, label = "Add sheet") {
    const shownBefore = this.sheet;
    this.sheetStep(label,
      () => { this.sheets.splice(at, 0, doc); this.current = at; },
      () => { this.sheets.splice(this.sheets.indexOf(doc), 1); this.current = Math.max(0, this.sheets.indexOf(shownBefore)); },
      { undo: () => shownBefore, redo: () => doc });
  }

  /** Delete a sheet (the file always keeps at least one). */
  deleteSheet(doc: Doc) {
    const i = this.sheets.indexOf(doc);
    if (i < 0 || this.sheets.length < 2) return;
    const shownBefore = this.sheet;
    const next = () => this.sheets[Math.min(i, this.sheets.length - 1)];
    this.sheetStep(`Delete "${doc.sheetName}"`,
      () => {
        this.sheets.splice(i, 1);
        // The sheet on screen keeps its place in the file's idea of "current".
        this.current = Math.max(0, this.sheets.indexOf(shownBefore === doc ? next() : shownBefore));
      },
      () => { this.sheets.splice(i, 0, doc); this.current = i; },
      { undo: () => doc, redo: () => (shownBefore === doc ? next() : shownBefore) });
  }

  /** Move the sheet at `from` to `to`. */
  moveSheet(from: number, to: number) {
    if (from === to || from < 0 || to < 0 || from >= this.sheets.length || to >= this.sheets.length) return;
    const doc = this.sheets[from];
    const move = (a: number, b: number) => {
      const shown = this.sheet;
      this.sheets.splice(a, 1);
      this.sheets.splice(b, 0, doc);
      this.current = this.sheets.indexOf(shown);
    };
    this.sheetStep("Move sheet", () => move(from, to), () => move(to, from));
  }

  /** Rename a sheet, updating references to it everywhere. */
  renameSheet(doc: Doc, name: string) {
    const old = doc.sheetName;
    if (old === name) return;
    // The formulas it rewrites, by sheet and position, so undo can put them back.
    const edits: { doc: Doc; r: number; c: number; was: string; now: string }[] = [];
    for (const s of this.sheets) s.rows.forEach((row, r) => {
      for (let c = 0; c < row.length; c++) {
        const v = row[c];
        if (v.charCodeAt(0) === 61 && v.includes("!")) {
          const nv = renameSheetInFormula(v, old, name);
          if (nv !== v) edits.push({ doc: s, r, c, was: v, now: nv });
        }
      }
    });
    const namesBefore = new Map(this.names);
    let namesAfter: Map<string, { name: string; ref: string }> | null = null;
    const apply = (forward: boolean) => {
      for (const e of edits) e.doc.rows[e.r][e.c] = forward ? e.now : e.was;
      for (const s of new Set(edits.map((e) => e.doc))) s.engine.structureChanged();
      doc.sheetName = forward ? name : old;
      if (forward) {
        if (namesAfter) this.names = new Map(namesAfter);
        else { this.rewriteNames((ref) => renameSheetInFormula("=" + ref, old, name).slice(1)); namesAfter = new Map(this.names); }
      } else this.names = new Map(namesBefore);
      for (const s of this.sheets) { s.engine.invalidate(); s.version++; }
    };
    this.sheetStep(`Rename "${old}"`, () => apply(true), () => apply(false), { undo: () => doc, redo: () => doc });
  }

  /** Tab colour (undefined: none). */
  setTabColor(doc: Doc, color: string | undefined) {
    const was = doc.tabColor;
    if (was === color) return;
    this.sheetStep("Tab colour", () => { doc.tabColor = color; doc.version++; }, () => { doc.tabColor = was; doc.version++; }, { undo: () => doc, redo: () => doc });
  }

  /** Protect a sheet from renaming and deleting (or stop protecting it). */
  setProtected(doc: Doc, on: boolean) {
    if (doc.protected === on) return;
    this.sheetStep(on ? "Protect sheet" : "Unprotect sheet", () => { doc.protected = on; doc.version++; }, () => { doc.protected = !on; doc.version++; }, { undo: () => doc, redo: () => doc });
  }

  /** After a sheet is added or removed, or names change, formulas pointing at them change. */
  recalcAll() {
    for (const s of this.sheets) { s.engine.namesChanged(); s.version++; }
  }

  constructor(name: string, path: string | null) {
    this.name = name;
    this.path = path;
  }

  get sheet(): Doc { return this.sheets[this.current]; }

  /** Changes whenever anything in the file changes (for AutoSave). */
  get token(): string {
    return `${this.historyVersion}|p${this.page?.version ?? 0}|` + this.sheets.map((s) => `${s.sheetName}:${s.version}`).join("|");
  }

  /** Unsaved changes: the history has moved since the last save, or something outside it changed. */
  get dirty(): boolean {
    const top = this.undoStack.length ? this.undoStack[this.undoStack.length - 1] : null;
    return this.dirtyOverride || top !== this.savedAt || this.sheets.some((s) => s.dirtyOverride)
      || (!!this.page && this.page.version !== this.page.savedVersion);
  }

  /** Mark as changed without an undo step (e.g. a recovered copy, which isn't on disk yet). */
  markDirty() {
    this.dirtyOverride = true;
    this.historyVersion++;
  }

  markSaved() {
    this.savedAt = this.undoStack.length ? this.undoStack[this.undoStack.length - 1] : null;
    this.dirtyOverride = false;
    for (const s of this.sheets) s.markSaved();
    if (this.page) this.page.savedVersion = this.page.version;
  }

  /**
   * Run a save. `write` must take its snapshot of the file before its first
   * await. The book is marked saved only if nothing changed while it ran, so
   * an edit made during a slow write stays unsaved. Returns whether it was.
   */
  async saveWith(write: () => Promise<void>): Promise<boolean> {
    const token = this.token;
    await write();
    if (this.token !== token) return false;
    this.markSaved();
    return true;
  }

  /** A sheet name not already taken: "Sheet2", "Sheet3"… */
  freshName(base = "Sheet"): string {
    const taken = new Set(this.sheets.map((s) => s.sheetName.toLowerCase()));
    for (let i = 1; ; i++) { const n = `${base}${i}`; if (!taken.has(n.toLowerCase())) return n; }
  }
}

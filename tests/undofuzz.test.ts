/* Undo/redo fuzzer (AUDIT.md T5). Runs random edits from fixed seeds, then undoes
 * every one and redoes every one, checking the whole book matches at each step.
 *
 * Two runs: "one sheet" keeps all edits and formulas on a single sheet; "two sheets"
 * mixes edits across sheets with cross-sheet formulas and named ranges.
 * List a seed in KNOWN_BAD (with the AUDIT.md finding) only while a known bug breaks it.
 *
 * To look into one seed, with the edits that led up to it and what differs:
 *   FUZZ_SEED=12 node scripts/test.mjs undofuzz
 */
import "./dom";
import { Doc, Book } from "../src/doc";
import { eq, ok, knownBug, done } from "./assert";

const SEEDS = 300;
const OPS = 40;
const KNOWN_BAD: Record<"one" | "two", number[]> = { one: [], two: [] };
const ONLY_SEED: number | null = process.env.FUZZ_SEED ? Number(process.env.FUZZ_SEED) : null;
const VERBOSE = ONLY_SEED !== null;

type Mode = "one" | "two";

function run(seedIn: number, mode: Mode): { ok: true; ops: number } | { ok: false; detail: string } {
  let seed = seedIn;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const ri = (n: number) => Math.floor(rnd() * n);

  const book = new Book("b", null);
  const s1 = new Doc("b", null, book); book.sheets.push(s1); s1.sheetName = "S1";
  const s2 = new Doc("b", null, book); book.sheets.push(s2); s2.sheetName = "S2";
  const init = (d: Doc) => {
    const rows: string[][] = [];
    for (let r = 0; r < 8; r++) {
      const row: string[] = [];
      for (let c = 0; c < 5; c++) {
        const other = mode === "two" ? `+${d === s1 ? "S2" : "S1"}!B${1 + ri(8)}` : "";
        row.push(rnd() < 0.3 ? `=A${1 + ri(8)}${other}` : String(ri(100)));
      }
      rows.push(row);
    }
    d.load(rows);
  };
  init(s1); init(s2);
  if (mode === "two") book.names.set("N1", { name: "N1", ref: "S1!$A$2:$B$4" });

  const snap = () => JSON.stringify({
    names: [...book.names.entries()].sort(),
    sheets: book.sheets.map((d) => {
      const rows = d.rows.map((row, r) => {
        const out: string[] = [];
        const n = Math.max(row.length, d.rowStyleArray(r)?.length ?? 0);
        for (let c = 0; c < n; c++) {
          const v = row[c] ?? "";
          const s = d.styleId(r, c) ? JSON.stringify(d.style(r, c)) : "";
          out.push(v + (s ? "§" + s : ""));
        }
        while (out.length && out[out.length - 1] === "") out.pop();
        return out.join("|") + (d.hiddenRows.has(row) ? "#H" : "") + (d.manualHeight(r) ? "#h" + d.manualHeight(r) : "");
      });
      while (rows.length && rows[rows.length - 1] === "") rows.pop();
      return { name: d.sheetName, rows, merges: d.merges, g: [d.gridRows, d.gridCols], obj: d.objects, w: [...d.widths].sort(), hid: [...d.hidden].sort(),
        tab: d.tabColor ?? null, prot: d.protected, filt: [...d.filters].map(([k, v]) => [k, [...v].sort()]).sort() };
    }),
  });

  const log: string[] = [];
  const op = (d: Doc) => {
    const R = Math.max(d.rows.length, 2), C = Math.max(d.cols, 2);
    switch (ri(mode === "two" ? 21 : 18)) {
      case 0: { const cells = []; for (let i = 0; i < 3; i++) cells.push({ r: ri(R + 2), c: ri(C + 1), v: rnd() < 0.3 ? `=B${1 + ri(R)}*2` : String(ri(50)) }); log.push("setCells " + JSON.stringify(cells)); d.setCells(cells); break; }
      case 1: { const cells = [{ r: ri(R), c: ri(C) }, { r: ri(R), c: ri(C) }]; log.push("format " + JSON.stringify(cells)); d.format(cells, (s) => ({ ...s, b: !s.b })); break; }
      case 2: { const at = ri(R + 1), n = 1 + ri(2), like = rnd() < 0.5 ? ri(R) : undefined; log.push(`insertRows ${at} ${n} ${like}`); d.insertRows(at, n, like); break; }
      case 3: { const rs = [ri(R), ri(R), ri(R)]; log.push(`deleteRows ${rs}`); d.deleteRows(rs); break; }
      case 4: { const at = ri(C + 1), n = 1 + ri(2), like = rnd() < 0.5 ? ri(C) : undefined; log.push(`insertCols ${at} ${n} ${like}`); d.insertCols(at, n, like); break; }
      case 5: { const at = ri(C), n = 1 + ri(2); log.push(`deleteCols ${at} ${n}`); d.deleteCols(at, n); break; }
      case 6: { const c = ri(C), desc = rnd() < 0.5; log.push(`sortBy ${c} ${desc}`); d.sortBy(c, desc); break; }
      case 7: { const r0 = ri(R), r1 = Math.min(R - 1, r0 + 1 + ri(3)), c0 = ri(C), c1 = Math.min(C - 1, c0 + ri(2)); log.push(`sortRange ${r0} ${r1} ${c0} ${c1}`); d.sortRange(r0, r1, c0, c1, c0, rnd() < 0.5); break; }
      case 8: { const r0 = ri(R), c0 = ri(C); const rect = { r0, c0, r1: r0 + ri(2), c1: c0 + ri(2) }; log.push(`merge ${JSON.stringify(rect)}`); d.merge(rect); break; }
      case 9: { const r0 = ri(R), c0 = ri(C); const rect = { r0, c0, r1: r0 + 2, c1: c0 + 2 }; log.push(`unmerge ${JSON.stringify(rect)}`); d.unmerge(rect); break; }
      case 10: {
        const axis = rnd() < 0.5 ? "row" : "col";
        const N = axis === "row" ? R : C;
        const n = 1 + ri(2), from = ri(Math.max(1, N - n)), to = ri(Math.max(1, N - n));
        if (d.canMove(axis, from, n, to)) { log.push(`moveBlock ${axis} ${from} ${n} ${to}`); d.moveBlock(axis, from, n, to, d.sel); }
        break;
      }
      case 11: { const rs = [ri(R)]; const hide = rnd() < 0.7; log.push(`setRowsHidden ${rs} ${hide}`); d.setRowsHidden(rs, hide); break; }
      case 12: { const rs = [ri(R)]; const h = rnd() < 0.7 ? 40 + ri(20) : null; log.push(`setRowHeights ${rs} ${h}`); d.setRowHeights(rs, h); break; }
      case 13: { const cs = [ri(C)]; const hide = rnd() < 0.7; log.push(`setColumnsHidden ${cs} ${hide}`); d.setColumnsHidden(cs, hide); break; }
      case 14: { const before = new Map(d.widths); d.widths.set(ri(C), 50 + ri(100)); log.push("commitWidths"); d.commitWidths(before); break; }
      case 15: { const before = d.snapshotObjects(); d.objects.push({ id: "o" + ri(1000), kind: "shape", shape: "rect", r: ri(R), c: ri(C), dx: 0, dy: 0, w: 10, h: 10 } as (typeof d.objects)[number]); log.push("commitObjects"); d.commitObjects(before); break; }
      case 16: { const c = ri(C); const vals = rnd() < 0.3 ? null : new Set([String(ri(100))]); log.push(`setFilter ${c} ${vals ? [...vals] : null}`); d.setFilter(c, vals); break; }
      case 17: { const on = rnd() < 0.5; log.push(`setTabColor ${on}`); book.setTabColor(d, on ? "@red" : undefined); break; }
      case 18: { const nm = "X" + ri(3); const ref = `S1!$A$${1 + ri(5)}`; log.push(`changeNames ${nm} ${ref}`); d.changeNames((m) => m.set(nm, { name: nm, ref })); break; }
      // Renaming sheets: formulas on both sheets name each other, so these rewrite them.
      case 19: { const to = d.sheetName.endsWith("x") ? d.sheetName.slice(0, -1) : d.sheetName + "x"; log.push(`renameSheet ${d.sheetName} to ${to}`); book.renameSheet(d, to); break; }
      case 20: { log.push("moveSheet 0 1"); book.moveSheet(0, 1); break; }
    }
  };

  // One undo history for the whole file: undo and redo go through the book.
  const steps: Doc[] = [];
  const states = [snap()];
  for (let i = 0; i < OPS; i++) {
    const d = mode === "two" && rnd() >= 0.7 ? s2 : s1;
    const before = book.historyLength;
    try { op(d); } catch (e) { return { ok: false, detail: `threw during ${log[log.length - 1]}: ${e}` }; }
    if (book.historyLength === before) { log.pop(); continue; }
    log[log.length - 1] = (d === s1 ? "S1." : "S2.") + log[log.length - 1];
    steps.push(d);
    states.push(snap());
  }
  const trail = (i: number, want = "") => {
    if (!VERBOSE) return "";
    const got = JSON.parse(snap()), exp = JSON.parse(want);
    const diff: string[] = [];
    got.sheets.forEach((sh: Record<string, unknown>, k: number) => {
      for (const key of Object.keys(sh)) {
        const a = JSON.stringify(sh[key]), b = JSON.stringify(exp.sheets[k]?.[key]);
        if (a !== b) diff.push(`sheet ${k} ${key}:\n      got ${a}\n      exp ${b}`);
      }
    });
    if (JSON.stringify(got.names) !== JSON.stringify(exp.names)) diff.push(`names: got ${JSON.stringify(got.names)} exp ${JSON.stringify(exp.names)}`);
    return "\n  edits:\n    " + log.slice(0, i + 1).join("\n    ") + "\n  differs:\n    " + diff.join("\n    ");
  };
  for (let i = steps.length - 1; i >= 0; i--) {
    try { book.undo(); } catch (e) { return { ok: false, detail: `undo threw at #${i} ${log[i]}: ${e}` }; }
    if (snap() !== states[i]) return { ok: false, detail: `undo of #${i} ${log[i]} doesn't restore the book${trail(i, states[i])}` };
  }
  for (let i = 0; i < steps.length; i++) {
    try { book.redo(); } catch (e) { return { ok: false, detail: `redo threw at #${i} ${log[i]}: ${e}` }; }
    if (snap() !== states[i + 1]) return { ok: false, detail: `redo of #${i} ${log[i]} doesn't match the original edit${trail(i, states[i + 1])}` };
  }
  return { ok: true, ops: steps.length };
}

let totalOps = 0;
for (const mode of ["one", "two"] as const) {
  const seeds = ONLY_SEED !== null ? [ONLY_SEED] : Array.from({ length: SEEDS }, (_, i) => i + 1);
  for (const seed of seeds) {
    const r = run(seed, mode);
    if (VERBOSE && !r.ok) console.log(`--- ${mode} seed ${seed}: ${r.detail}`);
    const label = `undo fuzz (${mode === "one" ? "one sheet" : "two sheets"}) seed ${seed}`;
    if (KNOWN_BAD[mode].includes(seed)) {
      knownBug("C3/D5", r.ok, true, label);
    } else {
      eq(r.ok ? "ok" : r.detail, "ok", label);
      if (r.ok) totalOps += r.ops;
    }
  }
}
if (ONLY_SEED === null) ok(totalOps > SEEDS * 20, "the fuzzer actually ran edits");
console.log(`undo fuzz: ${totalOps} edits undone and redone on passing seeds`);
done("UNDO FUZZ");

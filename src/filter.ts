import { Doc } from "./doc";
import { closeMenus } from "./ui";
import { colName, el, formatInt, parseNum } from "./util";
import { COND_OPS, condArgs, condMatches, condReady, type CondOp, type FilterCond } from "./filtercond";

const MAX_SHOWN = 1000;
let current: { close: () => void } | null = null;

/**
 * The per-column filter popover, as in Google Sheets: sort buttons, "Filter
 * by condition" (greater than, contains, is empty…) and "Filter by values"
 * (tick the values to show). Both can be used at once.
 */
export function openFilter(doc: Doc, col: number, x: number, y: number, onApply: () => void, onSort?: (desc: boolean) => void) {
  closeMenus();
  current?.close();

  // Count each distinct value in the column (below the header row).
  const counts = new Map<string, number>();
  const start = doc.frozenRows;
  for (let r = start; r < doc.rows.length; r++) {
    const v = doc.display(r, col);
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const values = [...counts.keys()].sort((a, b) => {
    if (a === "") return 1;
    if (b === "") return -1;
    const an = parseNum(a), bn = parseNum(b);
    if (!Number.isNaN(an) && !Number.isNaN(bn)) return an - bn;
    return coll.compare(a, b);
  });
  const hidden = new Set(doc.filters.get(col) ?? []);
  const had = doc.isFiltered(col);
  const total = doc.rows.length - Math.min(start, doc.rows.length);

  // Filter by condition: a choice of test, then one or two values.
  const opSel = el("select", { class: "field" }) as HTMLSelectElement;
  opSel.append(el("option", { value: "", text: "None" }));
  for (const o of COND_OPS) {
    if (o === "sep") { opSel.append(el("option", { disabled: "", text: "──────────" })); continue; }
    opSel.append(el("option", { value: o[0], text: o[1] }));
  }
  const saved = doc.conds.get(col);
  opSel.value = saved?.op ?? "";
  const valA = el("input", { class: "field", spellcheck: "false" }) as HTMLInputElement;
  const valB = el("input", { class: "field", spellcheck: "false", placeholder: "and" }) as HTMLInputElement;
  valA.value = saved?.a ?? "";
  valB.value = saved?.b ?? "";
  const condBox = el("div", { class: "cond" }, opSel, valA, valB);
  const cond = (): FilterCond | null => {
    const op = opSel.value as CondOp | "";
    if (!op) return null;
    const k = condArgs(op);
    return { op, a: k >= 1 ? valA.value : undefined, b: k === 2 ? valB.value : undefined };
  };
  const placeholder = (op: string) =>
    ["before", "after", "on"].includes(op) ? "Date, e.g. 4 Jan 2026"
      : ["gt", "ge", "lt", "le", "between", "notBetween"].includes(op) ? "Number"
        : "Value";

  const header = doc.freezeHeader ? doc.display(0, col) : "";
  const search = el("input", { class: "field", placeholder: `Search ${formatInt(values.length)} values`, spellcheck: "false" });
  const list = el("div", { class: "list" });
  const note = el("div", { class: "note" });
  const all = el("button", { text: "Select all" });
  const none = el("button", { text: "Clear" });
  const cancel = el("button", { class: "small-btn", text: "Cancel" });
  const apply = el("button", { class: "small-btn primary", text: "Apply" });
  const reset = el("button", { class: "small-btn", text: "Remove filter" });
  const sortUp = el("button", { class: "small-btn", text: "Sort A → Z" });
  const sortDown = el("button", { class: "small-btn", text: "Sort Z → A" });
  const summary = el("div", { class: "summary" });
  const panel = el("div", { class: "panel filter" },
    el("div", { class: "title", text: header ? `Filter “${header}”` : `Filter column ${colName(col)}` }),
    onSort ? el("div", { class: "sorts" }, sortUp, sortDown) : null,
    el("div", { class: "head", text: "Filter by condition" }),
    condBox,
    el("div", { class: "head", text: "Filter by values" }),
    search,
    el("div", { class: "links" }, all, none),
    list,
    note,
    summary,
    el("div", { class: "foot" }, had ? reset : null, el("span", { style: "flex:1" }), cancel, apply),
  );

  /** Show the value boxes the chosen condition needs, and how many rows would show. */
  function update() {
    const k = opSel.value ? condArgs(opSel.value as CondOp) : 0;
    valA.hidden = k < 1;
    valB.hidden = k < 2;
    valA.placeholder = placeholder(opSel.value);
    const c = cond();
    const usable = !c || condReady(c);
    valA.classList.toggle("bad", !usable && !!valA.value.trim());
    apply.disabled = !usable;
    // Values the condition rules out are greyed in the list.
    for (const lab of list.children) {
      const v = (lab as HTMLElement).dataset.v ?? "";
      lab.classList.toggle("out", !!c && usable && !condMatches(c, v));
    }
    let n = 0;
    for (const [v, cnt] of counts) if (!hidden.has(v) && (!c || !usable || condMatches(c, v))) n += cnt;
    summary.textContent = `${formatInt(n)} of ${formatInt(total)} rows will show`;
  }

  function shown(): string[] {
    const q = search.value.toLowerCase();
    return q ? values.filter((v) => v.toLowerCase().includes(q)) : values;
  }

  function render() {
    list.textContent = "";
    const vs = shown();
    for (const v of vs.slice(0, MAX_SHOWN)) {
      const cb = el("input", { type: "checkbox" });
      cb.checked = !hidden.has(v);
      cb.addEventListener("change", () => { if (cb.checked) hidden.delete(v); else hidden.add(v); update(); });
      list.append(el("label", { "data-v": v },
        cb,
        el("span", { class: "v", text: v === "" ? "(Blanks)" : v }),
        el("span", { class: "n", text: formatInt(counts.get(v) ?? 0) }),
      ));
    }
    note.textContent = vs.length > MAX_SHOWN ? `Showing ${formatInt(MAX_SHOWN)} of ${formatInt(vs.length)} — search to narrow down` : vs.length ? "" : "No matching values";
    note.hidden = !note.textContent;
    update();
  }

  search.addEventListener("input", render);
  all.addEventListener("click", () => { for (const v of shown()) hidden.delete(v); render(); });
  none.addEventListener("click", () => { for (const v of shown()) hidden.add(v); render(); });
  cancel.addEventListener("click", () => close());
  reset.addEventListener("click", () => { doc.setFilter(col, null); close(); onApply(); });
  apply.addEventListener("click", () => {
    const c = cond();
    if (c && !condReady(c)) return;
    doc.setFilter(col, new Set(hidden), c);
    close();
    onApply();
  });
  sortUp.addEventListener("click", () => { close(); onSort?.(false); });
  sortDown.addEventListener("click", () => { close(); onSort?.(true); });
  opSel.addEventListener("change", () => { update(); if (!valA.hidden) valA.focus(); });
  for (const f of [valA, valB]) f.addEventListener("input", update);
  for (const f of [search, valA, valB]) f.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); apply.click(); }
  });

  function onKey(e: KeyboardEvent) { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } }
  function onDown(e: PointerEvent) { if (!panel.contains(e.target as Node)) close(); }
  function close() {
    panel.remove();
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("pointerdown", onDown, true);
    current = null;
  }

  render();
  document.body.append(panel);
  const r = panel.getBoundingClientRect();
  panel.style.left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8)) + "px";
  panel.style.top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) + "px";
  if (saved && !valA.hidden) valA.focus(); else search.focus();
  setTimeout(() => {
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onDown, true);
  });
  current = { close };
}

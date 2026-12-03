/**
 * Find and replace in a page: the same panel as in sheets, with matches
 * highlighted in the text (decorations, so nothing is added to the page).
 */
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import type { Node as PMNode } from "prosemirror-model";
import { el, formatInt } from "./util";
import { icon } from "./toolbar";
import { cmdKey, keys } from "./platform";

const MAX_MATCHES = 10_000;

interface Hit { from: number; to: number }
interface FindState { query: string; caseSensitive: boolean; whole: boolean; hits: Hit[]; current: number; capped: boolean; deco: DecorationSet }

const key = new PluginKey<FindState>("pagefind");
const EMPTY: FindState = { query: "", caseSensitive: false, whole: false, hits: [], current: -1, capped: false, deco: DecorationSet.empty };

type Meta = { query?: string; caseSensitive?: boolean; whole?: boolean; current?: number };

/** Every place the query occurs, in document order (matches may cross bold/italic boundaries, not paragraphs). */
export function findAll(doc: PMNode, query: string, caseSensitive: boolean, whole: boolean): { hits: Hit[]; capped: boolean } {
  const hits: Hit[] = [];
  if (!query) return { hits, capped: false };
  const q = caseSensitive ? query : query.toLowerCase();
  let capped = false;
  doc.descendants((node, pos) => {
    if (capped) return false;
    if (!node.isTextblock) return true;
    // The block's text, and where each character sits in the document.
    let text = "";
    const at: number[] = [];
    node.forEach((child, offset) => {
      const start = pos + 1 + offset;
      if (child.isText) { for (let i = 0; i < child.text!.length; i++) at.push(start + i); text += child.text; }
      else { at.push(start); text += "\n"; } // a line break: never part of a match
    });
    const hay = caseSensitive ? text : text.toLowerCase();
    for (let i = hay.indexOf(q); i >= 0; i = hay.indexOf(q, i + Math.max(1, q.length))) {
      if (whole && (/[\p{L}\p{N}_]/u.test(hay[i - 1] ?? "") || /[\p{L}\p{N}_]/u.test(hay[i + q.length] ?? ""))) continue;
      hits.push({ from: at[i], to: at[i + q.length - 1] + 1 });
      if (hits.length >= MAX_MATCHES) { capped = true; return false; }
    }
    return false;
  });
  return { hits, capped };
}

function build(doc: PMNode, s: Omit<FindState, "hits" | "capped" | "deco">, near?: number): FindState {
  const { hits, capped } = findAll(doc, s.query, s.caseSensitive, s.whole);
  let current = s.current;
  if (near !== undefined) current = hits.findIndex((h) => h.to > near);
  if (current < 0 || current >= hits.length) current = hits.length ? 0 : -1;
  return { ...s, hits, capped, current, deco: decorate(doc, hits, current) };
}

function decorate(doc: PMNode, hits: Hit[], current: number): DecorationSet {
  return DecorationSet.create(doc, hits.map((h, i) => Decoration.inline(h.from, h.to, { class: i === current ? "find-hit current" : "find-hit" })));
}

export const findPlugin = new Plugin<FindState>({
  key,
  state: {
    init: () => EMPTY,
    apply(tr, prev, _old, state) {
      const meta = tr.getMeta(key) as Meta | undefined;
      if (meta) {
        const next = { query: meta.query ?? prev.query, caseSensitive: meta.caseSensitive ?? prev.caseSensitive, whole: meta.whole ?? prev.whole, current: meta.current ?? prev.current };
        if (next.query === prev.query && next.caseSensitive === prev.caseSensitive && next.whole === prev.whole && tr.docChanged === false) {
          return { ...prev, current: next.current, deco: decorate(state.doc, prev.hits, next.current) };
        }
        return build(state.doc, next, meta.current === undefined ? state.selection.from : undefined);
      }
      if (!prev.query) return prev;
      // Edited while searching: search again (the page is small next to a sheet; it's quick).
      if (tr.docChanged) return build(state.doc, prev);
      return prev;
    },
  },
  props: { decorations: (state) => key.getState(state)?.deco },
});

const findState = (state: EditorState) => key.getState(state) ?? EMPTY;

/** The panel. One for the app; it works on whichever page is showing. */
export class PageFind {
  private root: HTMLElement;
  private q: HTMLInputElement;
  private rep: HTMLInputElement;
  private repRow: HTMLElement;
  private count: HTMLElement;
  private opts = { caseSensitive: false, whole: false };

  constructor(private view: () => EditorView | null) {
    this.q = el("input", { class: "find-input", placeholder: "Find in document", spellcheck: "false" });
    this.rep = el("input", { class: "find-input", placeholder: "Replace with", spellcheck: "false" });
    this.count = el("span", { class: "count" });
    const iconBtn = (name: Parameters<typeof icon>[0], title: string) => el("button", { class: "find-icon", title }, icon(name, 18));
    const prev = iconBtn("arrowUp", "Previous (Shift+Enter)");
    const next = iconBtn("arrowDown", "Next (Enter)");
    const close = iconBtn("close", "Close (Esc)");
    const toggles = (["caseSensitive", "whole"] as const).map((k) => {
      const b = el("button", { class: "find-opt", text: k === "caseSensitive" ? "Match case" : "Whole word" });
      b.addEventListener("click", () => { this.opts[k] = !this.opts[k]; b.classList.toggle("on", this.opts[k]); this.search(); this.q.focus(); });
      return b;
    });
    const repOne = el("button", { class: "find-opt", text: "Replace" });
    const repAll = el("button", { class: "find-opt strong", text: "Replace all" });
    const showRep = el("button", { class: "find-opt", text: "Replace…", title: keys("Show replace (Ctrl+H)") });
    showRep.addEventListener("click", () => this.setReplace(this.repRow.hidden));
    this.repRow = el("div", { class: "row field-row" }, icon("redo", 16), this.rep, repOne, repAll);
    this.repRow.hidden = true;
    this.root = el("div", { class: "panel find page-find" },
      el("div", { class: "row field-row" }, icon("search", 16), this.q, this.count, prev, next, close),
      this.repRow,
      el("div", { class: "row opts" }, ...toggles, el("span", { style: "flex:1" }), showRep),
    );
    this.root.hidden = true;
    document.body.append(this.root);
    let timer = 0;
    this.q.addEventListener("input", () => { clearTimeout(timer); timer = window.setTimeout(() => this.search(), 80); });
    // Escape closes it wherever focus is in the panel (after clicking a button, too).
    this.root.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.close(); }
    });
    for (const inp of [this.q, this.rep]) inp.addEventListener("keydown", (e) => {
      if (e.key === "Escape") return; // the panel's handler
      e.stopPropagation(); // the app's shortcuts are for the page, not this box
      if (e.key === "Enter") {
        e.preventDefault();
        if (inp === this.rep) this.replaceOne(); else this.step(e.shiftKey ? -1 : 1);
      } else if (cmdKey(e) && e.key.toLowerCase() === "f") { e.preventDefault(); this.q.select(); }
    });
    prev.addEventListener("click", () => this.step(-1));
    next.addEventListener("click", () => this.step(1));
    close.addEventListener("click", () => this.close());
    repOne.addEventListener("click", () => this.replaceOne());
    repAll.addEventListener("click", () => this.replaceAll());
  }

  get isOpen() { return !this.root.hidden; }

  open(replace: boolean) {
    const v = this.view();
    if (!v) return;
    // Start with the selected words, as most editors do.
    const sel = v.state.selection;
    if (!sel.empty && sel.to - sel.from < 200) {
      const t = v.state.doc.textBetween(sel.from, sel.to, " ");
      if (t && !t.includes("\n")) this.q.value = t;
    }
    this.root.hidden = false;
    this.setReplace(replace || !this.repRow.hidden);
    this.q.focus();
    this.q.select();
    this.search();
  }

  close() {
    if (this.root.hidden) return;
    this.root.hidden = true;
    const v = this.view();
    if (v) { v.dispatch(v.state.tr.setMeta(key, { query: "" })); v.focus(); }
  }

  private setReplace(on: boolean) {
    this.repRow.hidden = !on;
    if (on) this.rep.focus();
  }

  /** Search again (after the query, options or page changed). */
  search() {
    const v = this.view();
    if (!v || this.root.hidden) return;
    v.dispatch(v.state.tr.setMeta(key, { query: this.q.value, ...this.opts }));
    this.reveal(v);
  }

  private step(dir: 1 | -1) {
    const v = this.view();
    if (!v) return;
    const s = findState(v.state);
    if (!s.hits.length) return;
    const current = (s.current + dir + s.hits.length) % s.hits.length;
    v.dispatch(v.state.tr.setMeta(key, { current }));
    this.reveal(v);
  }

  /** Show how many matches there are now (the page may have changed under the panel). */
  recount() {
    const v = this.view();
    if (!v) return;
    const s = findState(v.state);
    this.count.textContent = !this.q.value ? "" : !s.hits.length ? "No results"
      : `${formatInt(s.current + 1)} of ${formatInt(s.hits.length)}${s.capped ? "+" : ""}`;
  }

  /** Select the current match and bring it into view, keeping focus in the box. */
  private reveal(v: EditorView) {
    this.recount();
    const s = findState(v.state);
    const h = s.hits[s.current];
    if (!h) return;
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, h.from, h.to)).scrollIntoView());
  }

  private replaceOne() {
    const v = this.view();
    if (!v) return;
    const s = findState(v.state);
    const h = s.hits[s.current];
    if (!h) return;
    const tr: Transaction = this.rep.value ? v.state.tr.insertText(this.rep.value, h.from, h.to) : v.state.tr.delete(h.from, h.to);
    v.dispatch(tr);
    // Move on to the next one after the replaced text.
    const after = findState(v.state);
    const next = after.hits.findIndex((x) => x.from >= tr.mapping.map(h.to));
    v.dispatch(v.state.tr.setMeta(key, { current: next < 0 ? 0 : next }));
    this.reveal(v);
  }

  private replaceAll() {
    const v = this.view();
    if (!v) return;
    const s = findState(v.state);
    if (!s.hits.length) return;
    const tr = v.state.tr;
    // Back to front, so earlier positions stay put. One undo step.
    for (let i = s.hits.length - 1; i >= 0; i--) {
      const h = s.hits[i];
      if (this.rep.value) tr.insertText(this.rep.value, h.from, h.to); else tr.delete(h.from, h.to);
    }
    v.dispatch(tr);
    this.count.textContent = `Replaced ${formatInt(s.hits.length)}`;
    this.q.focus();
  }
}


/**
 * Bento Pages: the text editor. One ProseMirror view, shown in place of the
 * grid when a page's tab is open; each page keeps its own editor state (and
 * so its own undo history) in its Book, and the view swaps between them.
 *
 * The toolbar is built from the same buttons as the sheet toolbar and is
 * swapped into #toolbar by App while a page is showing. Beside the page, on
 * a wide enough window, an outline lists its headings.
 */
import "prosemirror-view/style/prosemirror.css";
import { EditorState, Selection, TextSelection, type Command, type Transaction } from "prosemirror-state";
import { EditorView, type NodeView } from "prosemirror-view";
import { history, undo, redo, undoDepth, redoDepth } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { baseKeymap, chainCommands, createParagraphNear, exitCode, liftEmptyBlock, setBlockType, splitBlockAs, toggleMark, wrapIn, lift } from "prosemirror-commands";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { inputRules, wrappingInputRule, textblockTypeInputRule, smartQuotes, ellipsis, emDash } from "prosemirror-inputrules";
import { dropCursor } from "prosemirror-dropcursor";
import type { MarkType, NodeType, Node as PMNode } from "prosemirror-model";
import type { Book } from "./doc";
import { DEFAULT_SPACING, PAGE_HUES, PageModel, SPACINGS, alignOf, schema, spacingOf, type Align, type Spacing } from "./pagemodel";
import { divider, grow, icon, toolButton, type ToolButton } from "./toolbar";
import { showMenu, showPopover } from "./ui";
import { el } from "./util";
import { keys } from "./platform";
import { ZOOMS } from "./grid";

/** New pages open a little zoomed out, so the whole width of the paper sits comfortably in the window. */
const DEFAULT_ZOOM = 0.9;
import { PageFind, findPlugin } from "./pagefind";
import { resolveColor, colorLabel, type Hue } from "./format";

const N = schema.nodes, M = schema.marks;
const LISTS = new Set([N.bullet_list, N.ordered_list, N.check_list]);

/* ------------------------------ commands ------------------------------ */

/** Set the alignment of every paragraph and heading in the selection. */
function setAlign(align: Align): Command {
  return (state, dispatch) => {
    const { from, to } = state.selection;
    const tr = state.tr;
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (node.type === N.paragraph || node.type === N.heading) {
        if (alignOf(node.attrs) !== align) tr.setNodeMarkup(pos, undefined, { ...node.attrs, align });
        return false;
      }
      return true;
    });
    if (!tr.docChanged) return false;
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** Set the line spacing of every paragraph in the selection. */
function setSpacing(spacing: Spacing): Command {
  return (state, dispatch) => {
    const { from, to } = state.selection;
    const tr = state.tr;
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (node.type === N.paragraph) {
        if (spacingOf(node.attrs) !== spacing) tr.setNodeMarkup(pos, undefined, { ...node.attrs, spacing });
        return false;
      }
      return true;
    });
    if (!tr.docChanged) return false;
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** Enter at the end of a line starts a paragraph that keeps the line's
 *  alignment and spacing (ProseMirror's own Enter starts a plain one). */
const splitKeep: Command = splitBlockAs((node, atEnd) => atEnd
  ? { type: N.paragraph, attrs: { align: alignOf(node.attrs), spacing: node.type === N.paragraph ? spacingOf(node.attrs) : DEFAULT_SPACING } }
  : null);

/** A heading of this level (0 = title), keeping the block's alignment; or back to normal text. */
function setStyle(level: number | null): Command {
  return (state, dispatch) => {
    const { $from } = state.selection;
    const attrs = { align: alignOf($from.parent.attrs) };
    return level === null
      ? setBlockType(N.paragraph, attrs)(state, dispatch)
      : setBlockType(N.heading, { ...attrs, level })(state, dispatch);
  };
}

/** Take every mark off the selection. */
const clearFormatting: Command = (state, dispatch) => {
  const { from, to, empty } = state.selection;
  if (empty) { dispatch?.(state.tr.setStoredMarks([])); return true; }
  dispatch?.(state.tr.removeMark(from, to));
  return true;
};

/** A colour (or highlight) on the selection; null takes it off. */
function setColour(type: MarkType, hue: Hue | null): Command {
  return (state, dispatch) => {
    const { from, to, empty } = state.selection;
    if (!dispatch) return true;
    if (empty) {
      const marks = type.removeFromSet(state.storedMarks ?? state.selection.$from.marks());
      dispatch(state.tr.setStoredMarks(hue ? type.create({ c: hue }).addToSet(marks) : marks));
    } else {
      const tr = state.tr.removeMark(from, to, type);
      if (hue) tr.addMark(from, to, type.create({ c: hue }));
      dispatch(tr);
    }
    return true;
  };
}

/** The list around the cursor (innermost), and its depth. */
function listAt(state: EditorState): { list: PMNode; depth: number } | null {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const n = $from.node(d);
    if (LISTS.has(n.type)) return { list: n, depth: d };
  }
  return null;
}

/** The kind of item a list holds. */
const itemOf = (list: NodeType) => (list === N.check_list ? N.check_item : N.list_item);

/**
 * In a list of this kind: out of it. In another kind: switched to this one
 * (bullets ↔ numbers in place; to or from a checklist by lifting the items
 * out and wrapping them again, as one step). Otherwise: a new list.
 */
function toggleList(type: NodeType): Command {
  return (state, dispatch) => {
    const at = listAt(state);
    if (!at) return wrapInList(type)(state, dispatch);
    if (at.list.type === type) return liftListItem(itemOf(type))(state, dispatch);
    if (at.list.type !== N.check_list && type !== N.check_list) {
      dispatch?.(state.tr.setNodeMarkup(state.selection.$from.before(at.depth), type, type === N.ordered_list ? { order: 1 } : null));
      return true;
    }
    let lifted: Transaction | null = null;
    if (!liftListItem(itemOf(at.list.type))(state, (t) => { lifted = t; })) return false;
    const tr = lifted! as Transaction;
    if (!dispatch) return true;
    let wrapped: Transaction | null = null;
    if (wrapInList(type)(state.apply(tr), (t) => { wrapped = t; })) {
      const w = wrapped! as Transaction;
      for (const step of w.steps) tr.step(step);
      tr.setSelection(TextSelection.create(tr.doc, w.selection.from, w.selection.to));
    }
    dispatch(tr.scrollIntoView());
    return true;
  };
}

const insertRule: Command = (state, dispatch) => {
  dispatch?.(state.tr.replaceSelectionWith(N.horizontal_rule.create()).scrollIntoView());
  return true;
};

const lineBreak: Command = chainCommands(exitCode, (state, dispatch) => {
  dispatch?.(state.tr.replaceSelectionWith(N.hard_break.create()).scrollIntoView());
  return true;
});

/** Enter / Tab / Shift-Tab in either kind of list. */
const splitItem: Command = chainCommands(splitListItem(N.list_item), splitListItem(N.check_item, { checked: false }));
const sinkItem: Command = chainCommands(sinkListItem(N.list_item), sinkListItem(N.check_item));
const liftItem: Command = chainCommands(liftListItem(N.list_item), liftListItem(N.check_item));

/** Tick or untick the checklist item(s) the selection is in. */
const toggleChecked: Command = (state, dispatch) => {
  const { from, to } = state.selection;
  const items: { pos: number; node: PMNode }[] = [];
  state.doc.nodesBetween(from, to, (node, pos) => { if (node.type === N.check_item) items.push({ pos, node }); });
  if (!items.length) return false;
  const on = !items.every((i) => i.node.attrs.checked);
  if (dispatch) {
    const tr = state.tr;
    for (const i of items) tr.setNodeMarkup(i.pos, undefined, { checked: on });
    dispatch(tr);
  }
  return true;
};

function markActive(state: EditorState, type: MarkType): boolean {
  const { from, $from, to, empty } = state.selection;
  if (empty) return !!type.isInSet(state.storedMarks || $from.marks());
  return state.doc.rangeHasMark(from, to, type);
}

/** The colour of this kind of mark where the selection starts. */
function markHue(state: EditorState, type: MarkType): Hue | null {
  const { $from, empty } = state.selection;
  const marks = empty ? (state.storedMarks || $from.marks()) : ($from.nodeAfter?.marks ?? $from.marks());
  return (type.isInSet(marks)?.attrs.c as Hue | undefined) ?? null;
}

function inside(state: EditorState, type: NodeType): boolean {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) if ($from.node(d).type === type) return true;
  return false;
}

/* ------------------------------ plugins ------------------------------ */

const shortcuts = keymap({
  "Mod-z": undo,
  "Shift-Mod-z": redo,
  "Mod-y": redo,
  "Mod-b": toggleMark(M.strong),
  "Mod-i": toggleMark(M.em),
  "Mod-u": toggleMark(M.underline),
  "Alt-Shift-5": toggleMark(M.strike), // Google Docs
  "Mod-Shift-x": toggleMark(M.strike), // Word / Pages
  "Mod-\\": clearFormatting,
  "Mod-Alt-0": setStyle(null),
  "Mod-Alt-1": setStyle(1),
  "Mod-Alt-2": setStyle(2),
  "Mod-Alt-3": setStyle(3),
  "Mod-Shift-l": setAlign("left"),
  "Mod-Shift-e": setAlign("center"),
  "Mod-Shift-r": setAlign("right"),
  "Mod-Shift-j": setAlign("justify"),
  "Mod-Shift-7": toggleList(N.ordered_list),
  "Mod-Shift-8": toggleList(N.bullet_list),
  "Mod-Shift-9": toggleList(N.check_list),
  "Mod-Enter": chainCommands(toggleChecked, lineBreak),
  "Enter": chainCommands(splitItem, createParagraphNear, liftEmptyBlock, splitKeep),
  "Tab": sinkItem,
  "Shift-Tab": liftItem,
  "Shift-Enter": lineBreak,
});

// Typing shortcuts, as in most editors: "- " starts a list, "1. " a numbered
// one, "[] " a checklist, "> " a quote, "# " to "### " headings; quotes turn curly.
const typing = inputRules({
  rules: [
    ...smartQuotes, ellipsis, emDash,
    wrappingInputRule(/^\s*\[([ xX]?)\]\s$/, N.check_list),
    wrappingInputRule(/^\s*([-+*•])\s$/, N.bullet_list),
    wrappingInputRule(/^(\d+)\.\s$/, N.ordered_list, (m) => ({ order: Math.min(1e6, +m[1]) }), (m, node) => node.childCount + node.attrs.order === +m[1]),
    wrappingInputRule(/^\s*>\s$/, N.blockquote),
    textblockTypeInputRule(/^(#{1,3})\s$/, N.heading, (m) => ({ level: m[1].length })),
  ],
});


/** A checklist item: a tick box (not part of the text) and the item's own content. */
class CheckItemView implements NodeView {
  dom: HTMLElement;
  contentDOM: HTMLElement;
  private box: HTMLElement;
  constructor(node: PMNode, view: EditorView, getPos: () => number | undefined) {
    this.box = el("span", { class: "tick", contenteditable: "false", role: "checkbox", "aria-checked": String(node.attrs.checked) });
    this.box.addEventListener("mousedown", (e) => {
      e.preventDefault(); // keep the cursor where it is
      const pos = getPos();
      const cur = pos === undefined ? null : view.state.doc.nodeAt(pos);
      if (cur && pos !== undefined) view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { checked: !cur.attrs.checked }));
    });
    this.contentDOM = el("div", { class: "body" });
    this.dom = el("li", { "data-checked": String(node.attrs.checked) }, this.box, this.contentDOM);
  }
  update(node: PMNode) {
    if (node.type !== N.check_item) return false;
    this.dom.dataset.checked = String(node.attrs.checked);
    this.box.setAttribute("aria-checked", String(node.attrs.checked));
    return true;
  }
  ignoreMutation(m: { target: Node }) { return m.target === this.box || m.target === this.dom; }
}

function plugins() {
  return [typing, shortcuts, keymap(baseKeymap), history(), dropCursor({ color: "var(--accent)", width: 2 }), findPlugin];
}

/** A page's editor state, made the first time it's shown (plugins can't be in the file format's model). */
function ready(model: PageModel): EditorState {
  if (!model.state.plugins.length) model.state = EditorState.create({ doc: model.state.doc, plugins: plugins() });
  return model.state;
}

type Theme = "light" | "dark" | "dusk";
/** A highlight's colour: the soft fill on a light page, the stronger one on a dark page (the soft one barely shows there). */
const hlToken = (h: Hue, theme: Theme) => `@${h}-${theme === "light" ? 1 : 2}`;

/* ------------------------------- editor ------------------------------- */

export interface PageHooks {
  /** The page's contents changed. */
  onChange(book: Book): void;
  /** The selection or contents changed (word count). Called at most once per frame. */
  onUpdate(): void;
  /** The zoom changed. */
  onZoom(z: number): void;
}

const STYLES: { label: string; level: number | null }[] = [
  { label: "Normal text", level: null },
  { label: "Title", level: 0 },
  { label: "Heading 1", level: 1 },
  { label: "Heading 2", level: 2 },
  { label: "Heading 3", level: 3 },
];

export class PageEditor {
  readonly root: HTMLElement;
  readonly view: EditorView;
  readonly find: PageFind;
  /** The book on screen, if any. */
  book: Book | null = null;
  zoom = 1;
  private paper: HTMLElement;
  private outline: HTMLElement;
  private tools: Record<string, ToolButton> = {};
  private toolNodes: HTMLElement[] | null = null;
  /** Where each page was scrolled to, so switching tabs comes back to the same place. */
  private scrolls = new WeakMap<Book, number>();
  private frame = 0;
  private outlineTimer = 0;
  private outlineDoc: PMNode | null = null;

  constructor(host: HTMLElement, private hooks: PageHooks) {
    this.paper = el("div", { class: "paper" });
    this.outline = el("nav", { class: "page-outline", "aria-label": "Outline", hidden: "" });
    this.root = el("div", { id: "page-view", hidden: "" }, this.paper);
    host.append(this.root, this.outline);
    this.view = new EditorView(this.paper, {
      state: EditorState.create({ schema }),
      attributes: { class: "page-text", spellcheck: "true", "aria-label": "Page" },
      nodeViews: { check_item: (node, view, getPos) => new CheckItemView(node, view, getPos) },
      dispatchTransaction: (tr) => this.apply(tr),
    });
    this.find = new PageFind(() => (this.showing ? this.view : null));
    const z = Number(localStorage.getItem("bento.pageZoom"));
    this.setZoom(z > 0 ? z : DEFAULT_ZOOM, false);
    // Clicking beside the text (the page's margins, or the grey round it)
    // puts the cursor on the nearest line, as in a word processor.
    this.root.addEventListener("mousedown", (e) => {
      const t = e.target as HTMLElement;
      if (e.button !== 0 || (t !== this.root && t !== this.paper)) return;
      e.preventDefault();
      const box = this.view.dom.getBoundingClientRect();
      const x = Math.min(Math.max(e.clientX, box.left + 1), box.right - 1);
      const y = Math.min(Math.max(e.clientY, box.top + 1), box.bottom - 1);
      const hit = this.view.posAtCoords({ left: x, top: y });
      const doc = this.view.state.doc;
      const sel = hit ? Selection.near(doc.resolve(hit.pos)) : e.clientY > box.bottom ? Selection.atEnd(doc) : Selection.atStart(doc);
      this.view.focus();
      this.view.dispatch(this.view.state.tr.setSelection(sel));
    });
    // Ctrl + wheel (or a trackpad pinch) zooms the page.
    this.root.addEventListener("wheel", (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      this.setZoom(this.zoom * Math.exp(-e.deltaY * 0.01));
    }, { passive: false });
    // Once a frame at most, so a fast scroll stays smooth.
    let marking = 0;
    this.root.addEventListener("scroll", () => { if (!marking) marking = requestAnimationFrame(() => { marking = 0; this.markOutline(); }); }, { passive: true });
    new ResizeObserver(() => this.placeOutline()).observe(this.root);
  }

  private apply(tr: Transaction) {
    const model = this.book?.page as PageModel | undefined;
    const state = this.view.state.apply(tr);
    this.view.updateState(state);
    if (!model || !this.book) return;
    model.state = state;
    if (tr.docChanged) {
      model.version++;
      this.hooks.onChange(this.book);
      this.scheduleOutline();
      if (this.find.isOpen) this.find.recount(); // typing or undo while searching
    }
    // The toolbar, outline and word count once per frame, not on every transaction.
    if (!this.frame) this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.refresh();
      this.markOutline();
      this.hooks.onUpdate();
    });
  }

  /** Show this page (its own state, undo history and scroll position). */
  show(book: Book) {
    if (this.book !== book) {
      if (this.book) this.scrolls.set(this.book, this.root.scrollTop);
      this.find.close();
      this.book = book;
      this.view.updateState(ready(book.page as PageModel));
      this.root.hidden = false;
      this.root.scrollTop = this.scrolls.get(book) ?? 0;
      this.buildOutline();
    }
    this.root.hidden = false;
    this.refresh();
  }

  hide() {
    if (this.book) this.scrolls.set(this.book, this.root.scrollTop);
    this.find.close();
    this.root.hidden = true;
    this.outline.hidden = true;
    this.book = null;
  }

  focus() { this.view.focus(); }

  get showing(): boolean { return !this.root.hidden && !!this.book; }

  /** Zoom the page (text and paper together). */
  setZoom(z: number, save = true) {
    z = Math.min(3, Math.max(0.5, Math.round(z * 100) / 100));
    this.zoom = z;
    this.root.style.setProperty("--pz", String(z));
    if (save) localStorage.setItem("bento.pageZoom", String(z));
    this.placeOutline();
    this.tools.zoom?.set({ text: this.zoomText() });
    this.hooks.onZoom(z);
  }

  stepZoom(dir: 1 | -1) {
    const next = dir > 0 ? ZOOMS.find((v) => v > this.zoom + 0.001) : [...ZOOMS].reverse().find((v) => v < this.zoom - 0.001);
    if (next) this.setZoom(next);
  }

  zoomMenu(x: number, y: number, onClose?: () => void) {
    showMenu(ZOOMS.map((z) => ({ label: `${Math.round(z * 100)}%`, checked: Math.abs(this.zoom - z) < 0.001, action: () => this.setZoom(z) })), x, y, onClose);
  }

  private zoomText() { return `${Math.round(this.zoom * 100)}%`; }

  private run(cmd: Command) {
    cmd(this.view.state, this.view.dispatch);
    this.view.focus();
  }

  private theme(): Theme {
    const t = (this.root.closest("[data-theme]") as HTMLElement | null)?.dataset.theme;
    return t === "dark" || t === "dusk" ? t : "light";
  }

  /* ------------------------------ outline ------------------------------ */

  private scheduleOutline() {
    clearTimeout(this.outlineTimer);
    this.outlineTimer = window.setTimeout(() => this.buildOutline(), 250);
  }

  /** The page's headings, beside it (only when there's room, and something to list). */
  private buildOutline() {
    const doc = this.view.state.doc;
    if (doc === this.outlineDoc) { this.placeOutline(); return; }
    this.outlineDoc = doc;
    const list = el("div", { class: "items" });
    doc.forEach((node, offset) => {
      if (node.type !== N.heading || !node.textContent.trim()) return;
      const b = el("button", { class: `lvl${node.attrs.level}`, text: node.textContent, title: node.textContent, "data-pos": String(offset) });
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", () => {
        const at = Number(b.dataset.pos);
        const n = this.view.state.doc.nodeAt(at);
        if (!n) return;
        this.view.dispatch(this.view.state.tr.setSelection(TextSelection.create(this.view.state.doc, at + 1 + n.content.size)));
        const dom = this.view.nodeDOM(at) as HTMLElement | null;
        if (dom) this.root.scrollTo({ top: dom.offsetTop + this.paper.offsetTop - 24, behavior: "smooth" });
        this.view.focus();
      });
      list.append(b);
    });
    this.outline.replaceChildren(el("div", { class: "h", text: "Outline" }), list);
    this.outline.dataset.count = String(list.childElementCount);
    this.placeOutline();
    this.markOutline();
  }

  private placeOutline() {
    if (!this.book || this.root.hidden) { this.outline.hidden = true; return; }
    const free = (this.root.clientWidth - this.paper.offsetWidth) / 2;
    this.outline.hidden = this.outline.dataset.count === "0" || free < 230;
  }

  /** Light up the heading whose section is on screen. */
  private markOutline() {
    if (this.outline.hidden) return;
    const line = this.root.scrollTop + this.root.clientHeight * 0.25;
    let current: Element | null = null;
    const buttons = this.outline.querySelectorAll<HTMLElement>("button");
    for (const b of buttons) {
      const dom = this.view.nodeDOM(Number(b.dataset.pos)) as HTMLElement | null;
      if (dom && dom.offsetTop + this.paper.offsetTop <= line) current = b;
      else break; // headings are in page order
    }
    current ??= buttons[0] ?? null;
    for (const b of buttons) if ((b === current) !== b.classList.contains("on")) b.classList.toggle("on");
  }

  /* ------------------------------ toolbar ------------------------------ */

  /** The toolbar's buttons (built once; App swaps them into #toolbar). */
  toolbar(): HTMLElement[] {
    if (this.toolNodes) return this.toolNodes;
    const t = (key: string, b: ToolButton) => { this.tools[key] = b; return b.el; };
    const styleBtn = toolButton({ text: "Normal text", caret: true, title: "Text style", onClick: (b) => {
      const r = b.getBoundingClientRect();
      const now = this.styleLevel();
      b.classList.add("open");
      showMenu(STYLES.map((s) => ({
        label: s.label, checked: s.level === now,
        key: s.level === null ? keys("Ctrl+Alt+0") : s.level > 0 ? keys(`Ctrl+Alt+${s.level}`) : undefined,
        action: () => this.run(setStyle(s.level)),
      })), r.left, r.bottom + 4, () => b.classList.remove("open"));
    } });
    styleBtn.el.classList.add("style-btn");
    const zoomBtn = toolButton({ text: this.zoomText(), caret: true, title: keys("Zoom (Ctrl+= / Ctrl+-)"), onClick: (b) => {
      const r = b.getBoundingClientRect();
      b.classList.add("open");
      this.zoomMenu(r.left, r.bottom + 4, () => b.classList.remove("open"));
    } });
    zoomBtn.el.classList.add("zoom-btn");
    const spacingBtn = toolButton({ icon: "lineSpacing", title: "Line spacing", onClick: (b) => {
      const r = b.getBoundingClientRect();
      const now = spacingOf(this.view.state.selection.$from.parent.attrs);
      b.classList.add("open");
      showMenu(SPACINGS.map((v) => ({
        label: v === "1" ? "Single" : v === "2" ? "Double" : v, checked: v === now,
        action: () => this.run(setSpacing(v)),
      })), r.left, r.bottom + 4, () => b.classList.remove("open"));
    } });
    this.toolNodes = [
      t("zoom", zoomBtn),
      divider(),
      t("undo", toolButton({ icon: "undo", title: keys("Undo (Ctrl+Z)"), onClick: () => this.run(undo) })),
      t("redo", toolButton({ icon: "redo", title: keys("Redo (Ctrl+Y)"), onClick: () => this.run(redo) })),
      divider(),
      t("style", styleBtn),
      divider(),
      t("bold", toolButton({ icon: "bold", title: keys("Bold (Ctrl+B)"), onClick: () => this.run(toggleMark(M.strong)) })),
      t("italic", toolButton({ icon: "italic", title: keys("Italic (Ctrl+I)"), onClick: () => this.run(toggleMark(M.em)) })),
      t("underline", toolButton({ icon: "underline", title: keys("Underline (Ctrl+U)"), onClick: () => this.run(toggleMark(M.underline)) })),
      t("strike", toolButton({ icon: "strike", title: keys("Strikethrough (Ctrl+Shift+X)"), onClick: () => this.run(toggleMark(M.strike)) })),
      t("color", toolButton({ icon: "textColor", title: "Text colour", onClick: (b) => this.palette(b, M.color) })),
      t("highlight", toolButton({ icon: "fill", title: "Highlight", onClick: (b) => this.palette(b, M.highlight) })),
      divider(),
      t("left", toolButton({ icon: "alignL", title: keys("Align left (Ctrl+Shift+L)"), onClick: () => this.run(setAlign("left")) })),
      t("center", toolButton({ icon: "alignC", title: keys("Centre (Ctrl+Shift+E)"), onClick: () => this.run(setAlign("center")) })),
      t("right", toolButton({ icon: "alignR", title: keys("Align right (Ctrl+Shift+R)"), onClick: () => this.run(setAlign("right")) })),
      t("justify", toolButton({ icon: "alignJ", title: keys("Justify (Ctrl+Shift+J)"), onClick: () => this.run(setAlign("justify")) })),
      t("spacing", spacingBtn),
      divider(),
      t("bullets", toolButton({ icon: "listBullet", title: keys("Bulleted list (Ctrl+Shift+8)"), onClick: () => this.run(toggleList(N.bullet_list)) })),
      t("numbers", toolButton({ icon: "listNumber", title: keys("Numbered list (Ctrl+Shift+7)"), onClick: () => this.run(toggleList(N.ordered_list)) })),
      t("checks", toolButton({ icon: "checklist", title: keys("Checklist (Ctrl+Shift+9)"), onClick: () => this.run(toggleList(N.check_list)) })),
      t("outdent", toolButton({ icon: "indentLess", title: "Decrease indent (Shift+Tab)", onClick: () => this.run(liftItem) })),
      t("indent", toolButton({ icon: "indentMore", title: "Increase indent (Tab)", onClick: () => this.run(sinkItem) })),
      divider(),
      t("quote", toolButton({ icon: "quote", title: "Quote", onClick: () => this.run(inside(this.view.state, N.blockquote) ? lift : wrapIn(N.blockquote)) })),
      t("rule", toolButton({ icon: "hr", title: "Divider", onClick: () => this.run(insertRule) })),
      divider(),
      t("clear", toolButton({ icon: "clearFormat", title: keys("Clear formatting (Ctrl+\\)"), onClick: () => this.run(clearFormatting) })),
      grow(),
      t("find", toolButton({ icon: "search", title: keys("Find and replace (Ctrl+F)"), onClick: () => (this.find.isOpen ? this.find.close() : this.find.open(false)) })),
    ];
    this.refresh();
    return this.toolNodes;
  }

  /** The colour swatches for text colour or highlight (the sheet palette's colours, by name). */
  private palette(anchor: HTMLElement, type: MarkType) {
    const theme = this.theme();
    const cur = markHue(this.view.state, type);
    const box = el("div", { class: "palette" });
    let close = () => {};
    const pick = (h: Hue | null) => { close(); this.run(setColour(type, h)); };
    const reset = el("button", { class: "reset" }, icon("clearFormat", 14), type === M.color ? "Automatic" : "No highlight");
    reset.addEventListener("mousedown", (e) => e.preventDefault());
    reset.addEventListener("click", () => pick(null));
    const row = el("div", { class: "swatches" });
    for (const h of PAGE_HUES) {
      const sw = el("button", { class: "swatch" + (cur === h ? " on" : ""), title: colorLabel(h) });
      sw.style.background = resolveColor(type === M.color ? `@${h}` : hlToken(h, theme), theme) ?? "transparent";
      sw.addEventListener("mousedown", (e) => e.preventDefault());
      sw.addEventListener("click", () => pick(h));
      row.append(sw);
    }
    box.append(reset, row);
    close = showPopover(anchor, box);
  }

  private styleLevel(): number | null {
    const p = this.view.state.selection.$from.parent;
    return p.type === N.heading ? (p.attrs.level as number) : null;
  }

  /** Light up the buttons that apply where the cursor is. */
  refresh() {
    if (!this.toolNodes || !this.book) return;
    const s = this.view.state;
    const tl = this.tools;
    const theme = this.theme();
    tl.undo.set({ disabled: undoDepth(s) === 0 });
    tl.redo.set({ disabled: redoDepth(s) === 0 });
    tl.style.set({ text: STYLES.find((x) => x.level === this.styleLevel())!.label });
    tl.bold.set({ on: markActive(s, M.strong) });
    tl.italic.set({ on: markActive(s, M.em) });
    tl.underline.set({ on: markActive(s, M.underline) });
    tl.strike.set({ on: markActive(s, M.strike) });
    const c = markHue(s, M.color), h = markHue(s, M.highlight);
    tl.color.set({ swatch: c ? resolveColor(`@${c}`, theme) : null });
    tl.highlight.set({ swatch: h ? resolveColor(hlToken(h, theme), theme) : null });
    const a = alignOf(s.selection.$from.parent.attrs);
    for (const k of ["left", "center", "right", "justify"] as const) tl[k].set({ on: a === k });
    const list = listAt(s)?.list.type ?? null;
    tl.bullets.set({ on: list === N.bullet_list });
    tl.numbers.set({ on: list === N.ordered_list });
    tl.checks.set({ on: list === N.check_list });
    tl.outdent.set({ disabled: !list });
    tl.indent.set({ disabled: !sinkItem(s) });
    tl.quote.set({ on: inside(s, N.blockquote) });
  }
}

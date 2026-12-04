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
import { EditorState, Plugin, PluginKey, Selection, TextSelection, type Command, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView, type NodeView } from "prosemirror-view";
import { history, undo, redo, undoDepth, redoDepth } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { baseKeymap, chainCommands, createParagraphNear, exitCode, liftEmptyBlock, setBlockType, splitBlockAs, toggleMark, wrapIn, lift } from "prosemirror-commands";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { inputRules, wrappingInputRule, textblockTypeInputRule, smartQuotes, ellipsis, emDash } from "prosemirror-inputrules";
import { dropCursor } from "prosemirror-dropcursor";
import type { Attrs, MarkType, NodeType, Node as PMNode } from "prosemirror-model";
import type { Book } from "./doc";
import {
  DEFAULT_SPACING, DEFAULT_STYLES, PAGE_HUES, PageModel, SPACINGS, STYLE_NAMES, alignOf, fontStack, paperOf, schema, setupOf, spacingOf, stylesOf,
  type Align, type PageSetup, type Spacing, type StyleName, type TextStyle,
} from "./pagemodel";
import { divider, grow, icon, toolButton, type ToolButton } from "./toolbar";
import { showMenu, showPopover } from "./ui";
import { el } from "./util";
import { keys } from "./platform";
import { ZOOMS } from "./grid";

/** New pages open a little zoomed out, so the whole width of the paper sits comfortably in the window. */
const DEFAULT_ZOOM = 0.9;
import { PageFind, findPlugin } from "./pagefind";
import { FONTS, resolveColor, colorLabel, type Hue } from "./format";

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

/* -------------------------- fonts, sizes, styles -------------------------- */

const PAGE_SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 48, 64, 72];
const SPACES = [0, 2, 4, 6, 8, 10, 12, 16, 18, 24, 32];
const fontName = (f: string) => (f === "Segoe UI" ? "Default" : f);
const LEVEL_STYLE: StyleName[] = ["title", "h1", "h2", "h3"];
/** The named style a block is in. */
const styleNameOf = (node: PMNode): StyleName => (node.type === N.heading ? LEVEL_STYLE[node.attrs.level as number] : "body");
const STYLE_LABEL: Record<StyleName, string> = { body: "Normal text", title: "Title", h1: "Heading 1", h2: "Heading 2", h3: "Heading 3" };

/** Put this kind of mark (with these attributes) on the selection, or take it off (null). */
function setMarkAttrs(type: MarkType, attrs: Attrs | null): Command {
  return (state, dispatch) => {
    const { from, to, empty, $from } = state.selection;
    if (empty) {
      const marks = type.removeFromSet(state.storedMarks || $from.marks());
      dispatch?.(state.tr.setStoredMarks(attrs ? type.create(attrs).addToSet(marks) : marks));
      return true;
    }
    const tr = state.tr.removeMark(from, to, type);
    if (attrs) tr.addMark(from, to, type.create(attrs));
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** A mark's attribute where the selection starts. */
function markValue(state: EditorState, type: MarkType, key: string): unknown {
  const { $from, empty } = state.selection;
  const marks = empty ? (state.storedMarks || $from.marks()) : ($from.nodeAfter?.marks ?? $from.marks());
  return type.isInSet(marks)?.attrs[key] ?? null;
}

/** The font and size where the cursor is: picked ones, else the paragraph's style's. */
function fontAt(state: EditorState) {
  const st = stylesOf(state.doc)[styleNameOf(state.selection.$from.parent)];
  return { font: (markValue(state, M.font, "f") as string | null) ?? st.font, size: (markValue(state, M.size, "pt") as number | null) ?? st.size, style: st };
}

/** A font for the selection; its style's own font takes the mark off. */
const setFont = (f: string): Command => (state, dispatch) => setMarkAttrs(M.font, f === fontAt(state).style.font ? null : { f })(state, dispatch);
const setSize = (pt: number): Command => (state, dispatch) => setMarkAttrs(M.size, pt === fontAt(state).style.size ? null : { pt })(state, dispatch);
/** One size bigger or smaller (Ctrl+Shift+. and Ctrl+Shift+, as in Docs and Pages). */
const stepSize = (dir: 1 | -1): Command => (state, dispatch) => {
  const now = fontAt(state).size;
  const next = dir > 0 ? PAGE_SIZES.find((v) => v > now) : [...PAGE_SIZES].reverse().find((v) => v < now);
  return next ? setSize(next)(state, dispatch) : false;
};

/** Change a named style: every paragraph in it follows. */
function setStyleDef(name: StyleName, change: Partial<TextStyle>): Command {
  return (state, dispatch) => {
    const styles = stylesOf(state.doc);
    dispatch?.(state.tr.setDocAttribute("styles", { ...styles, [name]: { ...styles[name], ...change } }));
    return true;
  };
}

/** What the text at the cursor looks like, as a change to its style (empty if it matches). */
function styleOverrides(state: EditorState): Partial<TextStyle> {
  const { font, size, style } = fontAt(state);
  const bold = markActive(state, M.strong) || style.bold, italic = markActive(state, M.em) || style.italic;
  const color = (markValue(state, M.color, "c") as string | null) ?? style.color;
  const out: Partial<TextStyle> = {};
  if (font !== style.font) out.font = font;
  if (size !== style.size) out.size = size;
  if (bold !== style.bold) out.bold = bold;
  if (italic !== style.italic) out.italic = italic;
  if (color !== style.color) out.color = color;
  return out;
}

/** Make the cursor's style look like the text at the cursor (as Pages' "Update"), and take the now-needless marks off its paragraph(s). */
const updateStyleToMatch: Command = (state, dispatch) => {
  const change = styleOverrides(state);
  if (!Object.keys(change).length) return false;
  if (dispatch) {
    const name = styleNameOf(state.selection.$from.parent);
    const styles = stylesOf(state.doc);
    const tr = state.tr.setDocAttribute("styles", { ...styles, [name]: { ...styles[name], ...change } });
    const { from, to } = state.selection;
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (!node.isTextblock) return true;
      if (styleNameOf(node) === name) {
        const a = pos + 1, b = pos + node.nodeSize - 1;
        if (change.font) tr.removeMark(a, b, M.font);
        if (change.size) tr.removeMark(a, b, M.size);
        if (change.color !== undefined) tr.removeMark(a, b, M.color);
        if (change.bold) tr.removeMark(a, b, M.strong);
        if (change.italic) tr.removeMark(a, b, M.em);
      }
      return false;
    });
    dispatch(tr);
  }
  return true;
};

/** Change the page setup (paper, orientation, margins, pageless). */
const setSetup = (change: Partial<PageSetup>): Command => (state, dispatch) => {
  dispatch?.(state.tr.setDocAttribute("setup", { ...setupOf(state.doc), ...change }));
  return true;
};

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
  "Mod-Shift-.": stepSize(1),
  "Mod->": stepSize(1),
  "Mod-Shift-,": stepSize(-1),
  "Mod-<": stepSize(-1),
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

/* ------------------------------ pages ------------------------------ */
// The paged view: the editor measures where each page ends (see
// PageEditor.paginate) and puts a spacer there, as a widget, so the next line
// starts on the next sheet. The sheets themselves are drawn behind the text:
// one long paper, with the desk showing through the gaps (.page-sep).

const pagesKey = new PluginKey<DecorationSet>("pages");
const pagesPlugin = new Plugin<DecorationSet>({
  key: pagesKey,
  state: {
    init: () => DecorationSet.empty,
    apply: (tr, set) => (tr.getMeta(pagesKey) as DecorationSet | undefined) ?? set.map(tr.mapping, tr.doc),
  },
  props: { decorations: (s) => pagesKey.getState(s) },
});
/** The desk between two sheets, in CSS pixels at 100%. */
const PAGE_GAP = 20;

function gapWidget(h: number): HTMLElement {
  const d = document.createElement("span");
  d.className = "page-gap";
  d.style.height = `${h}px`;
  d.contentEditable = "false";
  return d;
}

/** The lines of a block of text, top to bottom (client coordinates). */
function lineBoxes(dom: HTMLElement, skip: (r: DOMRect) => boolean) {
  const range = document.createRange();
  range.selectNodeContents(dom);
  const rects = [...range.getClientRects()].filter((r) => r.height > 0 && !skip(r)).sort((a, b) => a.top - b.top);
  const lines: { top: number; bottom: number; left: number }[] = [];
  for (const r of rects) {
    const last = lines[lines.length - 1];
    if (last && r.top < last.bottom - 2) { last.top = Math.min(last.top, r.top); last.bottom = Math.max(last.bottom, r.bottom); last.left = Math.min(last.left, r.left); }
    else lines.push({ top: r.top, bottom: r.bottom, left: r.left });
  }
  return lines;
}

/** Where a page break before this block goes: before its list item when it opens one (so the bullet moves with it). */
function blockAnchor(doc: PMNode, pos: number): number {
  let $p = doc.resolve(pos);
  while ($p.depth > 0 && $p.index() === 0 && ($p.parent.type === N.list_item || $p.parent.type === N.check_item)) $p = doc.resolve($p.before());
  return $p.pos;
}

function plugins() {
  return [typing, shortcuts, keymap(baseKeymap), history(), dropCursor({ color: "var(--accent)", width: 2 }), findPlugin, pagesPlugin];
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
  private seps: HTMLElement;
  /** How many sheets the page fills (1 when pageless). */
  pages = 1;
  private pageTimer = 0;
  private lastBreaks = "";
  private lookKey = "";
  private toolNodes: HTMLElement[] | null = null;
  /** Where each page was scrolled to, so switching tabs comes back to the same place. */
  private scrolls = new WeakMap<Book, number>();
  private frame = 0;
  private outlineTimer = 0;
  private outlineDoc: PMNode | null = null;

  constructor(host: HTMLElement, private hooks: PageHooks) {
    this.seps = el("div", { class: "page-seps", "aria-hidden": "true" });
    this.paper = el("div", { class: "paper" }, this.seps);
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
      this.dragSelect(e, true); // and dragging from there selects
    });
    this.view.dom.addEventListener("mousedown", (e) => { if (e.button === 0 && e.detail === 1 && !e.shiftKey) this.dragSelect(e, false); });
    // Ctrl + wheel (or a trackpad pinch) zooms the page. Passive, so scrolling
    // stays with the system (a listener that can cancel a scroll makes WebKit
    // scroll on the main thread, and the bounce at the top and bottom sticks).
    // The web view itself never zooms (Tauri turns that off).
    this.root.addEventListener("wheel", (e) => {
      if (e.ctrlKey) this.setZoom(this.zoom * Math.exp(-e.deltaY * 0.01));
    }, { passive: true });
    // Once a frame at most, so a fast scroll stays smooth.
    let marking = 0;
    this.root.addEventListener("scroll", () => { if (!marking) marking = requestAnimationFrame(() => { marking = 0; this.markOutline(); }); }, { passive: true });
    new ResizeObserver(() => { this.placeOutline(); this.paginateSoon(); }).observe(this.root);
    void document.fonts?.ready.then(() => this.paginateSoon());
  }

  /**
   * A drag that selects text. The browser stops extending a selection once
   * the pointer leaves the page (the desk round it can't be selected), so
   * from then on, and for a drag that began on the desk, this follows the
   * pointer itself: to the nearest line, and scrolling while the pointer is
   * above or below the view.
   */
  private dragSelect(start: MouseEvent, own: boolean) {
    let anchor: number | null = own ? this.view.state.selection.anchor : null;
    let at = { x: start.clientX, y: start.clientY };
    let scroll = 0;
    const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
    const extend = () => {
      if (anchor === null) return;
      const box = this.view.dom.getBoundingClientRect(), vis = this.root.getBoundingClientRect();
      const hit = this.view.posAtCoords({
        left: clamp(at.x, box.left + 1, box.right - 1),
        top: clamp(at.y, Math.max(box.top, vis.top) + 1, Math.min(box.bottom, vis.bottom) - 1),
      });
      if (!hit) return;
      const st = this.view.state;
      if (st.selection.anchor === anchor && st.selection.head === hit.pos) return;
      this.view.dispatch(st.tr.setSelection(TextSelection.between(st.doc.resolve(anchor), st.doc.resolve(hit.pos))));
    };
    const tick = () => {
      const vis = this.root.getBoundingClientRect();
      const dy = at.y < vis.top ? at.y - vis.top : at.y > vis.bottom ? at.y - vis.bottom : 0;
      if (!dy) { scroll = 0; return; }
      this.root.scrollTop += Math.max(-40, Math.min(40, dy / 2));
      extend();
      scroll = requestAnimationFrame(tick);
    };
    const move = (e: MouseEvent) => {
      if (!(e.buttons & 1)) { up(); return; }
      at = { x: e.clientX, y: e.clientY };
      if (anchor === null) {
        const vis = this.root.getBoundingClientRect();
        if (this.view.dom.contains(e.target as Node) && at.y > vis.top && at.y < vis.bottom) return; // the browser has it
        anchor = this.view.state.selection.anchor;
      }
      e.preventDefault();
      extend();
      if (!scroll) scroll = requestAnimationFrame(tick);
    };
    const up = () => {
      window.removeEventListener("mousemove", move, true);
      window.removeEventListener("mouseup", up, true);
      cancelAnimationFrame(scroll);
    };
    window.addEventListener("mousemove", move, true);
    window.addEventListener("mouseup", up, true);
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
      this.paginateSoon();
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
      this.lastBreaks = "";
      this.refresh();
      this.paginate();
      this.root.scrollTop = this.scrolls.get(book) ?? 0;
      this.buildOutline();
    }
    this.root.hidden = false;
    this.refresh();
    this.paginateSoon(0);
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
    this.paginateSoon(0);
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

  /* ------------------------------ pages ------------------------------ */

  private paginateSoon(delay = 60) {
    clearTimeout(this.pageTimer);
    this.pageTimer = window.setTimeout(() => this.paginate(), delay);
  }

  /**
   * Lay the page out on sheets. Every line's place is measured as it would
   * be with no breaks at all (the spacers already in the page are taken
   * back out), so one pass is enough: a line that runs past a sheet's end
   * gets a spacer before it, as tall as the rest of the sheet, both margins
   * and the gap. A paragraph splits between lines; a heading moves with the
   * paragraph after it; a single line taller than a sheet is left to run on.
   */
  private paginate() {
    if (!this.showing) return;
    const state = this.view.state;
    const setup = setupOf(state.doc);
    const { h, m } = paperOf(setup);
    const z = this.zoom, margin = m * z, gap = PAGE_GAP * z, content = (h - 2 * m) * z;
    const breaks: { pos: number; h: number }[] = [];
    // The paper's width and margins first: they decide where the lines wrap.
    this.layoutPaper(setup, this.pages);
    if (!setup.pageless) {
      const top0 = this.view.dom.getBoundingClientRect().top;
      const gaps = [...this.view.dom.querySelectorAll<HTMLElement>(".page-gap")].map((g) => { const r = g.getBoundingClientRect(); return { top: r.top - top0, h: r.height }; });
      const nat = (y: number) => { let less = 0; for (const g of gaps) if (g.top + g.h <= y + 0.5) less += g.h; return y - less; };
      const isGap = (r: DOMRect) => gaps.some((g) => Math.abs(r.top - top0 - g.top) < 1 && Math.abs(r.height - g.h) < 1);
      let end = content, start = 0;
      let heading: { pos: number; top: number } | null = null;
      const breakAt = (pos: number, top: number) => { breaks.push({ pos, h: end - top + 2 * margin + gap }); start = top; end = top + content; };
      state.doc.descendants((node, pos) => {
        if (!node.isTextblock && !node.isAtom) return true;
        const dom = this.view.nodeDOM(pos);
        if (!(dom instanceof HTMLElement)) return false;
        const r = dom.getBoundingClientRect();
        const top = nat(r.top - top0), bottom = nat(r.bottom - top0);
        const before = () => {
          if (heading && heading.top > start + 0.5) breakAt(heading.pos, heading.top); // keep a heading with what follows it
          else if (top > start + 0.5) breakAt(blockAnchor(state.doc, pos), top);
        };
        if (bottom > end + 0.5) {
          const lines = node.isTextblock ? lineBoxes(dom, isGap) : [];
          if (!lines.length) before();
          lines.forEach((l, i) => {
            const lt = nat(l.top - top0), lb = nat(l.bottom - top0);
            if (lb <= end + 0.5 || lt <= start + 0.5) return;
            if (i === 0) { before(); return; }
            const hit = this.view.posAtCoords({ left: l.left + 1, top: (l.top + l.bottom) / 2 });
            if (hit && hit.pos > pos && hit.pos < pos + node.nodeSize - 1) breakAt(hit.pos, lt);
          });
        }
        heading = node.type === N.heading ? { pos: blockAnchor(state.doc, pos), top } : null;
        return false;
      });
    }
    const n = breaks.length + 1;
    this.layoutPaper(setup, n);
    const key = breaks.map((b) => `${b.pos}:${Math.round(b.h)}`).join(",");
    if (key !== this.lastBreaks) {
      this.lastBreaks = key;
      const set = DecorationSet.create(state.doc, breaks.map((b) => Decoration.widget(b.pos, () => gapWidget(b.h), { side: -1, key: `gap${Math.round(b.h)}`, ignoreSelection: true })));
      this.view.dispatch(state.tr.setMeta(pagesKey, set).setMeta("addToHistory", false));
    }
    if (n !== this.pages) { this.pages = n; this.hooks.onUpdate(); }
  }

  /** The paper's size, margins and sheets. */
  private layoutPaper(setup: PageSetup, n: number) {
    const { w, h, m } = paperOf(setup);
    const st = this.paper.style;
    st.setProperty("--paper-w", String(w));
    st.setProperty("--paper-h", String(h));
    st.setProperty("--paper-m", String(m));
    this.paper.classList.toggle("pageless", setup.pageless);
    st.minHeight = setup.pageless ? "" : `calc((${n} * ${h} + ${n - 1} * ${PAGE_GAP}) * var(--pz) * 1px)`;
    const seps = setup.pageless ? 0 : n - 1;
    if (this.seps.childElementCount !== seps || this.seps.dataset.h !== String(h)) {
      this.seps.dataset.h = String(h);
      this.seps.replaceChildren(...Array.from({ length: seps }, (_, i) => {
        const d = el("div", { class: "page-sep" });
        d.style.top = `calc(${(i + 1) * (h + PAGE_GAP) - PAGE_GAP} * var(--pz) * 1px)`;
        return d;
      }));
    }
    // Printing uses the same paper and margins.
    let print = document.getElementById("page-print") as HTMLStyleElement | null;
    if (!print) { print = document.createElement("style"); print.id = "page-print"; document.head.append(print); }
    const css = `@page { size: ${w}px ${h}px; margin: ${m}px; }`;
    if (print.textContent !== css) print.textContent = css;
  }

  /** The page's text styles, as CSS variables (and their print colours). */
  private look() {
    const styles = stylesOf(this.view.state.doc), theme = this.theme();
    const key = JSON.stringify(styles) + theme;
    if (key === this.lookKey) return;
    this.lookKey = key;
    const st = this.paper.style;
    for (const n of STYLE_NAMES) {
      const s = styles[n];
      st.setProperty(`--${n}-font`, fontStack(s.font));
      st.setProperty(`--${n}-size`, String(s.size));
      st.setProperty(`--${n}-weight`, s.bold ? "600" : "400");
      st.setProperty(`--${n}-style`, s.italic ? "italic" : "normal");
      st.setProperty(`--${n}-color`, (s.color && resolveColor(`@${s.color}`, theme)) || "var(--text)");
      st.setProperty(`--${n}-pcolor`, (s.color && resolveColor(`@${s.color}`, "light")) || "#1f1e1d");
      st.setProperty(`--${n}-before`, String(s.before));
      st.setProperty(`--${n}-after`, String(s.after));
    }
  }

  /** The page setup menu: paper, orientation, margins, or pageless. */
  private setupMenu(b: HTMLElement) {
    const s = setupOf(this.view.state.doc);
    const r = b.getBoundingClientRect();
    const go = (c: Partial<PageSetup>) => () => this.run(setSetup(c));
    b.classList.add("open");
    showMenu([
      { label: "Pageless", checked: s.pageless, action: go({ pageless: !s.pageless }) },
      "sep",
      { label: "Paper size", disabled: s.pageless, children: [
        { label: "US Letter", key: "8.5 × 11 in", checked: s.size === "letter", action: go({ size: "letter" }) },
        { label: "A4", key: "210 × 297 mm", checked: s.size === "a4", action: go({ size: "a4" }) },
      ] },
      { label: "Orientation", children: [
        { label: "Portrait", checked: !s.landscape, action: go({ landscape: false }) },
        { label: "Landscape", checked: s.landscape, action: go({ landscape: true }) },
      ] },
      { label: "Margins", children: [
        { label: "Narrow", key: "½ in", checked: s.margins === "narrow", action: go({ margins: "narrow" }) },
        { label: "Normal", key: "1 in", checked: s.margins === "normal", action: go({ margins: "normal" }) },
        { label: "Wide", key: "1½ in", checked: s.margins === "wide", action: go({ margins: "wide" }) },
      ] },
    ], Math.min(r.left, window.innerWidth - 240), r.bottom + 4, () => b.classList.remove("open"));
  }

  /** The text-style menu: pick a style; or update, change or reset the one the cursor is in. */
  private styleMenu(b: HTMLElement) {
    const r = b.getBoundingClientRect();
    const state = this.view.state;
    const styles = stylesOf(state.doc);
    const name = styleNameOf(state.selection.$from.parent);
    const cur = styles[name];
    const label = STYLE_LABEL[name];
    const change = (c: Partial<TextStyle>) => () => this.run(setStyleDef(name, c));
    const isDefault = JSON.stringify(cur) === JSON.stringify(DEFAULT_STYLES[name]);
    b.classList.add("open");
    showMenu([
      ...STYLES.map((s) => {
        const n = s.level === null ? "body" : LEVEL_STYLE[s.level];
        return {
          label: s.label, checked: n === name, font: styles[n].font === "Segoe UI" ? undefined : styles[n].font,
          key: s.level === null ? keys("Ctrl+Alt+0") : s.level > 0 ? keys(`Ctrl+Alt+${s.level}`) : undefined,
          action: () => this.run(setStyle(s.level)),
        };
      }),
      "sep",
      { label: `Update “${label}” to match`, disabled: !Object.keys(styleOverrides(state)).length, action: () => this.run(updateStyleToMatch) },
      { label: `Change “${label}”`, children: [
        { label: "Font", children: FONTS.map((f) => ({ label: fontName(f), font: f === "Segoe UI" ? undefined : f, checked: cur.font === f, action: change({ font: f }) })) },
        { label: "Size", children: PAGE_SIZES.map((pt) => ({ label: `${pt} pt`, checked: cur.size === pt, action: change({ size: pt }) })) },
        { label: "Bold", checked: cur.bold, action: change({ bold: !cur.bold }) },
        { label: "Italic", checked: cur.italic, action: change({ italic: !cur.italic }) },
        { label: "Space before", children: SPACES.map((pt) => ({ label: `${pt} pt`, checked: cur.before === pt, action: change({ before: pt }) })) },
        { label: "Space after", children: SPACES.map((pt) => ({ label: `${pt} pt`, checked: cur.after === pt, action: change({ after: pt }) })) },
      ] },
      { label: `Reset “${label}”`, disabled: isDefault, action: change({ ...DEFAULT_STYLES[name] }) },
    ], r.left, r.bottom + 4, () => b.classList.remove("open"));
  }

  /* ------------------------------ toolbar ------------------------------ */

  /** The toolbar's buttons (built once; App swaps them into #toolbar). */
  toolbar(): HTMLElement[] {
    if (this.toolNodes) return this.toolNodes;
    const t = (key: string, b: ToolButton) => { this.tools[key] = b; return b.el; };
    const styleBtn = toolButton({ text: "Normal text", caret: true, title: "Text style", onClick: (b) => this.styleMenu(b) });
    styleBtn.el.classList.add("style-btn");
    const fontBtn = toolButton({ text: "Default", caret: true, title: "Font", onClick: (b) => {
      const r = b.getBoundingClientRect();
      const now = fontAt(this.view.state).font;
      b.classList.add("open");
      showMenu(FONTS.map((f) => ({ label: fontName(f), font: f === "Segoe UI" ? undefined : f, checked: f === now, action: () => this.run(setFont(f)) })),
        r.left, r.bottom + 4, () => b.classList.remove("open"));
    } });
    fontBtn.el.classList.add("font-btn");
    const sizeBtn = toolButton({ text: "11", caret: true, title: keys("Size (Ctrl+Shift+. / Ctrl+Shift+,)"), onClick: (b) => {
      const r = b.getBoundingClientRect();
      const now = fontAt(this.view.state).size;
      b.classList.add("open");
      showMenu(PAGE_SIZES.map((pt) => ({ label: String(pt), checked: pt === now, action: () => this.run(setSize(pt)) })),
        r.left, r.bottom + 4, () => b.classList.remove("open"));
    } });
    sizeBtn.el.classList.add("psize-btn");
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
      t("font", fontBtn),
      t("size", sizeBtn),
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
      t("setup", toolButton({ icon: "page", title: "Page setup", onClick: (b) => this.setupMenu(b) })),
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
    if (!this.book) return;
    this.look();
    if (!this.toolNodes) return;
    const s = this.view.state;
    const tl = this.tools;
    const theme = this.theme();
    tl.undo.set({ disabled: undoDepth(s) === 0 });
    tl.redo.set({ disabled: redoDepth(s) === 0 });
    tl.style.set({ text: STYLES.find((x) => x.level === this.styleLevel())!.label });
    const f = fontAt(s);
    tl.font.set({ text: fontName(f.font) });
    (tl.font.el.querySelector(".txt") as HTMLElement | null)?.style.setProperty("font-family", f.font === "Segoe UI" ? "" : `"${f.font}", var(--font-ui)`);
    tl.size.set({ text: String(f.size) });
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

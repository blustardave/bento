/**
 * Bento Pages: the text editor. One ProseMirror view, shown in place of the
 * grid when a page's tab is open; each page keeps its own editor state (and
 * so its own undo history) in its Book, and the view swaps between them.
 *
 * The toolbar is built from the same buttons as the sheet toolbar and is
 * swapped into #toolbar by App while a page is showing.
 */
import "prosemirror-view/style/prosemirror.css";
import { EditorState, Plugin, Selection, type Command, type Transaction } from "prosemirror-state";
import { EditorView, Decoration, DecorationSet } from "prosemirror-view";
import { history, undo, redo, undoDepth, redoDepth } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { baseKeymap, chainCommands, exitCode, setBlockType, toggleMark, wrapIn, lift } from "prosemirror-commands";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { inputRules, wrappingInputRule, textblockTypeInputRule, smartQuotes, ellipsis, emDash } from "prosemirror-inputrules";
import { dropCursor } from "prosemirror-dropcursor";
import type { MarkType, NodeType } from "prosemirror-model";
import type { Book } from "./doc";
import { PageModel, alignOf, schema, type Align } from "./pagemodel";
import { divider, grow, toolButton, type ToolButton } from "./toolbar";
import { showMenu } from "./ui";
import { el } from "./util";
import { keys } from "./platform";

const N = schema.nodes, M = schema.marks;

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

/** In a list: out of it. Otherwise a list of this kind. */
function toggleList(type: NodeType): Command {
  return (state, dispatch) => {
    const { $from } = state.selection;
    for (let d = $from.depth; d > 0; d--) {
      const n = $from.node(d);
      if (n.type === N.bullet_list || n.type === N.ordered_list) {
        if (n.type === type) return liftListItem(N.list_item)(state, dispatch);
        if (dispatch) dispatch(state.tr.setNodeMarkup($from.before(d), type, type === N.ordered_list ? { order: 1 } : null));
        return true;
      }
    }
    return wrapInList(type)(state, dispatch);
  };
}

const insertRule: Command = (state, dispatch) => {
  dispatch?.(state.tr.replaceSelectionWith(N.horizontal_rule.create()).scrollIntoView());
  return true;
};

function markActive(state: EditorState, type: MarkType): boolean {
  const { from, $from, to, empty } = state.selection;
  if (empty) return !!type.isInSet(state.storedMarks || $from.marks());
  return state.doc.rangeHasMark(from, to, type);
}

function inside(state: EditorState, type: NodeType): boolean {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) if ($from.node(d).type === type) return true;
  return false;
}

/** The innermost list around the cursor, if any. */
function listType(state: EditorState): NodeType | null {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const t = $from.node(d).type;
    if (t === N.bullet_list || t === N.ordered_list) return t;
  }
  return null;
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
  "Enter": splitListItem(N.list_item),
  "Tab": sinkListItem(N.list_item),
  "Shift-Tab": liftListItem(N.list_item),
  "Shift-Enter": chainCommands(exitCode, (state, dispatch) => {
    dispatch?.(state.tr.replaceSelectionWith(N.hard_break.create()).scrollIntoView());
    return true;
  }),
  "Mod-Enter": chainCommands(exitCode, (state, dispatch) => {
    dispatch?.(state.tr.replaceSelectionWith(N.hard_break.create()).scrollIntoView());
    return true;
  }),
});

// Typing shortcuts, as in most editors: "- " starts a list, "1. " a numbered
// one, "> " a quote, "# " to "### " headings; quotes turn curly.
const typing = inputRules({
  rules: [
    ...smartQuotes, ellipsis, emDash,
    wrappingInputRule(/^\s*([-+*])\s$/, N.bullet_list),
    wrappingInputRule(/^(\d+)\.\s$/, N.ordered_list, (m) => ({ order: Math.min(1e6, +m[1]) }), (m, node) => node.childCount + node.attrs.order === +m[1]),
    wrappingInputRule(/^\s*>\s$/, N.blockquote),
    textblockTypeInputRule(/^(#{1,3})\s$/, N.heading, (m) => ({ level: m[1].length })),
  ],
});

/** "Start writing…" on an empty page. */
const placeholder = new Plugin({
  props: {
    decorations(state) {
      const d = state.doc;
      if (d.childCount !== 1 || d.firstChild!.type !== N.paragraph || d.firstChild!.content.size) return null;
      return DecorationSet.create(d, [Decoration.node(0, d.firstChild!.nodeSize, { class: "empty", "data-placeholder": "Start writing…" })]);
    },
  },
});

function plugins() {
  return [typing, shortcuts, keymap(baseKeymap), history(), dropCursor({ color: "var(--accent)", width: 2 }), placeholder];
}

/** A page's editor state, made the first time it's shown (plugins can't be in the file format's model). */
function ready(model: PageModel): EditorState {
  if (!model.state.plugins.length) model.state = EditorState.create({ doc: model.state.doc, plugins: plugins() });
  return model.state;
}

/* ------------------------------- editor ------------------------------- */

export interface PageHooks {
  /** The page's contents changed. */
  onChange(book: Book): void;
  /** The selection or contents changed (toolbar and word count). */
  onUpdate(): void;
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
  /** The book on screen, if any. */
  book: Book | null = null;
  private tools: Record<string, ToolButton> = {};
  private toolNodes: HTMLElement[] | null = null;

  constructor(host: HTMLElement, private hooks: PageHooks) {
    const paper = el("div", { class: "paper" });
    this.root = el("div", { id: "page-view", hidden: "" }, paper);
    host.append(this.root);
    this.view = new EditorView(paper, {
      state: EditorState.create({ schema }),
      attributes: { class: "page-text", spellcheck: "true", "aria-label": "Page" },
      dispatchTransaction: (tr) => this.apply(tr),
    });
    // Clicking the margin round the page puts the cursor at the nearest end.
    this.root.addEventListener("mousedown", (e) => {
      if (e.target !== this.root && e.target !== paper) return;
      e.preventDefault();
      const r = paper.getBoundingClientRect();
      const atEnd = e.clientY > r.top + paper.scrollHeight / 2;
      this.view.focus();
      const sel = atEnd ? Selection.atEnd(this.view.state.doc) : Selection.atStart(this.view.state.doc);
      this.view.dispatch(this.view.state.tr.setSelection(sel));
    });
  }

  private apply(tr: Transaction) {
    const model = this.book?.page as PageModel | undefined;
    const state = this.view.state.apply(tr);
    this.view.updateState(state);
    if (!model || !this.book) return;
    model.state = state;
    if (tr.docChanged) { model.version++; this.hooks.onChange(this.book); }
    this.refresh();
    this.hooks.onUpdate();
  }

  /** Show this page (its own state and undo history). */
  show(book: Book) {
    const model = book.page as PageModel;
    if (this.book !== book) {
      this.book = book;
      this.view.updateState(ready(model));
      this.root.scrollTop = 0;
    }
    this.root.hidden = false;
    this.refresh();
  }

  hide() {
    this.root.hidden = true;
    this.book = null;
  }

  focus() { this.view.focus(); }

  get showing(): boolean { return !this.root.hidden && !!this.book; }

  private run(cmd: Command) {
    cmd(this.view.state, this.view.dispatch);
    this.view.focus();
  }

  /** The toolbar's buttons (built once; App swaps them into #toolbar). */
  toolbar(): HTMLElement[] {
    if (this.toolNodes) return this.toolNodes;
    const t = (key: string, b: ToolButton) => { this.tools[key] = b; return b.el; };
    const styleBtn = toolButton({ text: "Normal text", caret: true, title: "Text style", onClick: (b) => {
      const r = b.getBoundingClientRect();
      const now = this.styleLevel();
      b.classList.add("open");
      showMenu(STYLES.map((s) => ({ label: s.label, checked: s.level === now, action: () => this.run(setStyle(s.level)) })),
        r.left, r.bottom + 4, () => b.classList.remove("open"));
    } });
    styleBtn.el.classList.add("style-btn");
    this.toolNodes = [
      t("undo", toolButton({ icon: "undo", title: keys("Undo (Ctrl+Z)"), onClick: () => this.run(undo) })),
      t("redo", toolButton({ icon: "redo", title: keys("Redo (Ctrl+Y)"), onClick: () => this.run(redo) })),
      divider(),
      t("style", styleBtn),
      divider(),
      t("bold", toolButton({ icon: "bold", title: keys("Bold (Ctrl+B)"), onClick: () => this.run(toggleMark(M.strong)) })),
      t("italic", toolButton({ icon: "italic", title: keys("Italic (Ctrl+I)"), onClick: () => this.run(toggleMark(M.em)) })),
      t("underline", toolButton({ icon: "underline", title: keys("Underline (Ctrl+U)"), onClick: () => this.run(toggleMark(M.underline)) })),
      t("strike", toolButton({ icon: "strike", title: keys("Strikethrough (Ctrl+Shift+X)"), onClick: () => this.run(toggleMark(M.strike)) })),
      divider(),
      t("left", toolButton({ icon: "alignL", title: keys("Align left (Ctrl+Shift+L)"), onClick: () => this.run(setAlign("left")) })),
      t("center", toolButton({ icon: "alignC", title: keys("Centre (Ctrl+Shift+E)"), onClick: () => this.run(setAlign("center")) })),
      t("right", toolButton({ icon: "alignR", title: keys("Align right (Ctrl+Shift+R)"), onClick: () => this.run(setAlign("right")) })),
      t("justify", toolButton({ icon: "alignJ", title: keys("Justify (Ctrl+Shift+J)"), onClick: () => this.run(setAlign("justify")) })),
      divider(),
      t("bullets", toolButton({ icon: "listBullet", title: keys("Bulleted list (Ctrl+Shift+8)"), onClick: () => this.run(toggleList(N.bullet_list)) })),
      t("numbers", toolButton({ icon: "listNumber", title: keys("Numbered list (Ctrl+Shift+7)"), onClick: () => this.run(toggleList(N.ordered_list)) })),
      t("outdent", toolButton({ icon: "indentLess", title: "Decrease indent (Shift+Tab)", onClick: () => this.run(liftListItem(N.list_item)) })),
      t("indent", toolButton({ icon: "indentMore", title: "Increase indent (Tab)", onClick: () => this.run(sinkListItem(N.list_item)) })),
      divider(),
      t("quote", toolButton({ icon: "quote", title: "Quote", onClick: () => this.run(inside(this.view.state, N.blockquote) ? lift : wrapIn(N.blockquote)) })),
      t("rule", toolButton({ icon: "hr", title: "Divider", onClick: () => this.run(insertRule) })),
      divider(),
      t("clear", toolButton({ icon: "clearFormat", title: keys("Clear formatting (Ctrl+\\)"), onClick: () => this.run(clearFormatting) })),
      grow(),
    ];
    this.refresh();
    return this.toolNodes;
  }

  private styleLevel(): number | null {
    const p = this.view.state.selection.$from.parent;
    return p.type === N.heading ? (p.attrs.level as number) : null;
  }

  /** Light up the buttons that apply where the cursor is. */
  private refresh() {
    if (!this.toolNodes) return;
    const s = this.view.state;
    const tl = this.tools;
    tl.undo.set({ disabled: undoDepth(s) === 0 });
    tl.redo.set({ disabled: redoDepth(s) === 0 });
    tl.style.set({ text: STYLES.find((x) => x.level === this.styleLevel())!.label });
    tl.bold.set({ on: markActive(s, M.strong) });
    tl.italic.set({ on: markActive(s, M.em) });
    tl.underline.set({ on: markActive(s, M.underline) });
    tl.strike.set({ on: markActive(s, M.strike) });
    const a = alignOf(s.selection.$from.parent.attrs);
    for (const k of ["left", "center", "right", "justify"] as const) tl[k].set({ on: a === k });
    const list = listType(s);
    tl.bullets.set({ on: list === N.bullet_list });
    tl.numbers.set({ on: list === N.ordered_list });
    tl.outdent.set({ disabled: !list });
    tl.indent.set({ disabled: !sinkListItem(N.list_item)(s) });
    tl.quote.set({ on: inside(s, N.blockquote) });
  }
}


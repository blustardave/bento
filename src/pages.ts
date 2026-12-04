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
import "prosemirror-gapcursor/style/gapcursor.css";
import { AllSelection, EditorState, NodeSelection, Plugin, PluginKey, Selection, TextSelection, type Command, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView, type NodeView } from "prosemirror-view";
import { history, undo, redo, undoDepth, redoDepth } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { baseKeymap, chainCommands, createParagraphNear, exitCode, liftEmptyBlock, setBlockType, splitBlockAs, toggleMark, wrapIn, lift } from "prosemirror-commands";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { InputRule, inputRules, wrappingInputRule, textblockTypeInputRule, smartQuotes, ellipsis, emDash } from "prosemirror-inputrules";
import { dropCursor } from "prosemirror-dropcursor";
import { gapCursor } from "prosemirror-gapcursor";
import {
  addColumnAfter, addColumnBefore, addRowAfter, addRowBefore, CellSelection, deleteColumn, deleteRow, deleteTable, goToNextCell, isInTable,
  mergeCells, splitCell, tableEditing, toggleHeaderRow,
} from "prosemirror-tables";
import type { Attrs, Mark, MarkType, NodeType, Node as PMNode } from "prosemirror-model";
import type { Book } from "./doc";
import {
  DEFAULT_SPACING, DEFAULT_STYLES, MAX_HF_CHARS, MAX_IMAGE_CHARS, MAX_INDENT, PAGE_HUES, PageModel, SPACINGS, STYLE_NAMES, alignOf, fontStack, hfOf, hrefFromInput,
  paperOf, safeHref, schema, setupOf, spacingOf, stylesOf,
  type Align, type HeaderFooter, type PageSetup, type Spacing, type StyleName, type TextStyle,
} from "./pagemodel";
import { ImageView, TableView } from "./pageviews";
import { IMAGE_TYPES, loadImage } from "./imageload";
import { openUrl } from "./native";
import { safeImageUrl } from "./sanitize";
import { divider, grow, icon, toolButton, type IconName, type ToolButton } from "./toolbar";
import { formDialog, showMenu, showPopover, toast, type MenuItem } from "./ui";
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
      if (node.type === N.image) {
        // Pictures go left, centre or right (justified is centred).
        const a = align === "justify" ? "center" : align;
        if (node.attrs.align !== a) tr.setNodeMarkup(pos, undefined, { ...node.attrs, align: a });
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

/** Set some paragraph attributes (indent, space before or after) on every paragraph in the selection. */
function setParaAttrs(change: Attrs): Command {
  return (state, dispatch) => {
    const { from, to } = state.selection;
    const tr = state.tr;
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (node.type === N.paragraph) {
        if (Object.keys(change).some((k) => node.attrs[k] !== change[k])) tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...change });
        return false;
      }
      return true;
    });
    if (!tr.docChanged) return false;
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** Indent (or outdent) every paragraph in the selection by a step (half an inch). */
function indentBy(dir: 1 | -1): Command {
  return (state, dispatch) => {
    const { from, to } = state.selection;
    const tr = state.tr;
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (node.type === N.paragraph) {
        const v = Math.max(0, Math.min(MAX_INDENT, (node.attrs.indent as number) + dir));
        if (v !== node.attrs.indent) tr.setNodeMarkup(pos, undefined, { ...node.attrs, indent: v });
        return false;
      }
      return !LISTS.has(node.type) && node.type !== N.table;
    });
    if (!tr.docChanged) return false;
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** The paragraph the cursor is in, if it's a plain paragraph (not in a list or table). */
function plainPara(state: EditorState): PMNode | null {
  const p = state.selection.$from.parent;
  return p.type === N.paragraph && !listAt(state) && !isInTable(state) ? p : null;
}

/** Enter at the end of a line starts a paragraph that keeps the line's
 *  alignment, spacing and indent (ProseMirror's own Enter starts a plain one). */
const splitKeep: Command = splitBlockAs((node, atEnd) => atEnd
  ? { type: N.paragraph, attrs: node.type === N.paragraph
    ? { align: alignOf(node.attrs), spacing: spacingOf(node.attrs), indent: node.attrs.indent, before: node.attrs.before, after: node.attrs.after }
    : { align: alignOf(node.attrs), spacing: DEFAULT_SPACING } }
  : null);

/** Enter with everything selected (Ctrl+A): the page is emptied to two blank lines, the cursor on the second. */
const enterOverAll: Command = (state, dispatch) => {
  if (!(state.selection instanceof AllSelection)) return false;
  if (dispatch) {
    const tr = state.tr.replaceWith(0, state.doc.content.size, [N.paragraph.create(), N.paragraph.create()]);
    dispatch(tr.setSelection(TextSelection.create(tr.doc, tr.doc.content.size - 1)).scrollIntoView());
  }
  return true;
};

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
/** The alignment picker's choices: value, icon, label. */
const ALIGNS: [Align, IconName, string][] = [
  ["left", "alignL", "Align left (Ctrl+Shift+L)"],
  ["center", "alignC", "Centre (Ctrl+Shift+E)"],
  ["right", "alignR", "Align right (Ctrl+Shift+R)"],
  ["justify", "alignJ", "Justify (Ctrl+Shift+J)"],
];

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

/**
 * Put a block (a divider, page break, picture or table) in at the cursor,
 * splitting the paragraph if the cursor is in the middle of one, with a
 * paragraph after it to carry on typing in. Returns where the block went.
 */
function insertBlock(state: EditorState, node: PMNode): Transaction | null {
  // A page break or table can't go in a table: they go after it.
  let tr = state.tr;
  if (isInTable(state) && (node.type === N.page_break || node.type === N.table)) {
    const $f = state.selection.$from;
    let d = $f.depth;
    while (d > 0 && $f.node(d).type !== N.table) d--;
    if (!d) return null;
    const after = $f.after(d);
    tr = tr.insert(after, node);
    const end = after + node.nodeSize;
    if (!tr.doc.resolve(end).nodeAfter?.isTextblock) tr.insert(end, N.paragraph.create());
    return tr.setSelection(TextSelection.create(tr.doc, end + 1));
  }
  tr.replaceSelectionWith(node);
  const end = tr.selection.to;
  const $e = tr.doc.resolve(end);
  if (!$e.parent.inlineContent) {
    if (!$e.nodeAfter?.isTextblock) tr.insert(end, N.paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, end + 1));
  }
  return tr;
}

const insertRule: Command = (state, dispatch) => {
  const tr = insertBlock(state, N.horizontal_rule.create());
  if (!tr) return false;
  dispatch?.(tr.scrollIntoView());
  return true;
};

/** Everything after the cursor starts on a new page (Ctrl+Enter, as in Docs and Word). */
const insertPageBreak: Command = (state, dispatch) => {
  const tr = insertBlock(state, N.page_break.create());
  if (!tr) return false;
  dispatch?.(tr.scrollIntoView());
  return true;
};

/** A table of this size, with the cursor in its first cell. */
function insertTable(rows: number, cols: number): Command {
  return (state, dispatch) => {
    const cell = () => N.table_cell.create(null, N.paragraph.create());
    const table = N.table.create(null, Array.from({ length: rows }, () => N.table_row.create(null, Array.from({ length: cols }, cell))));
    const tr = insertBlock(state, table);
    if (!tr) return false;
    let at = -1;
    tr.doc.descendants((n, pos) => { if (at < 0 && n === table) at = pos; return at < 0; });
    if (at >= 0) tr.setSelection(TextSelection.create(tr.doc, at + 4));
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** Tab: the next cell (a new row after the last); in a list, a level in; otherwise the paragraph's indent. */
function tabKey(dir: 1 | -1): Command {
  return (state, dispatch) => {
    if (isInTable(state)) {
      if (goToNextCell(dir)(state, dispatch)) return true;
      if (dir > 0 && dispatch) {
        // In the last cell: a new row, and into its first cell.
        let added: Transaction | null = null;
        addRowAfter(state, (t) => { added = t; });
        if (added) {
          const next = state.apply(added as Transaction);
          let moved: Transaction | null = null;
          goToNextCell(1)(next, (t) => { moved = t; });
          const tr = added as Transaction;
          if (moved) for (const step of (moved as Transaction).steps) tr.step(step);
          if (moved) tr.setSelection(TextSelection.create(tr.doc, (moved as Transaction).selection.from, (moved as Transaction).selection.to));
          dispatch(tr.scrollIntoView());
        }
      }
      return true; // never Tab out of the page
    }
    if (listAt(state)) { (dir > 0 ? sinkItem : liftItem)(state, dispatch); return true; }
    indentBy(dir)(state, dispatch);
    return true;
  };
}

/* ------------------------------ links ------------------------------ */

/** The link around the cursor (or the start of the selection): where it runs, and to. */
function linkAt(state: EditorState): { from: number; to: number; href: string } | null {
  const { $from } = state.selection;
  if (!$from.parent.inlineContent) return null;
  const mark = M.link.isInSet($from.nodeAfter?.marks ?? []) ?? M.link.isInSet($from.nodeBefore?.marks ?? []);
  if (!mark) return null;
  const start = $from.start(), at = $from.parentOffset;
  let run: { a: number; b: number } | null = null, hit: { a: number; b: number } | null = null;
  $from.parent.forEach((child, off) => {
    if (hit) return;
    if (mark.isInSet(child.marks)) {
      run = run && run.b === off ? { a: run.a, b: off + child.nodeSize } : { a: off, b: off + child.nodeSize };
      if (run.a <= at && at <= run.b) hit = run;
    } else run = null;
  });
  if (!hit) return null;
  const h = hit as { a: number; b: number };
  return { from: start + h.a, to: start + h.b, href: mark.attrs.href as string };
}

/** Link the selection (or the link the cursor is in) to this address; null takes the link off. With
 *  `text`, the linked text becomes that (or is put in at the cursor, if nothing is selected). */
function setLink(href: string | null, text?: string): Command {
  return (state, dispatch) => {
    let { from, to } = state.selection;
    const cur = linkAt(state);
    if (from === to && cur) ({ from, to } = cur);
    const tr = state.tr;
    if (text !== undefined && text !== state.doc.textBetween(from, to)) {
      if (!text) return false;
      const marks: readonly Mark[] = M.link.removeFromSet(state.doc.resolve(from).marksAcross(state.doc.resolve(to)) ?? state.selection.$from.marks());
      tr.replaceWith(from, to, schema.text(text, marks));
      to = from + text.length;
    }
    if (from === to) return false;
    tr.removeMark(from, to, M.link);
    if (href) tr.addMark(from, to, M.link.create({ href }));
    tr.setSelection(TextSelection.create(tr.doc, to));
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** Typing a space after a web address links it (as in Docs and Pages). */
const autoLink = new InputRule(/(^|[\s(\[])((?:https?:\/\/|www\.)[^\s]+?)([.,;:!?)\]'"]*)\s$/, (state, m, start, end) => {
  const url = m[2];
  const href = hrefFromInput(url);
  if (!href) return null;
  const from = start + m[1].length, to = from + url.length;
  if (state.doc.rangeHasMark(from, to, M.link)) return null;
  return state.tr.addMark(from, to, M.link.create({ href })).insertText(" ", end);
});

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
  "Mod-Enter": chainCommands(toggleChecked, insertPageBreak),
  "Enter": chainCommands(enterOverAll, splitItem, createParagraphNear, liftEmptyBlock, splitKeep),
  "Tab": tabKey(1),
  "Shift-Tab": tabKey(-1),
  "Shift-Enter": lineBreak,
});

// Typing shortcuts, as in most editors: "- " starts a list, "1. " a numbered
// one, "[] " a checklist, "> " a quote, "# " to "### " headings; quotes turn curly.
const typing = inputRules({
  rules: [
    ...smartQuotes, ellipsis, emDash, autoLink,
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

/** A spacer's height: `units` (the rest of the sheet and both margins, in CSS pixels at 100%) and the
 *  desk between the sheets, at the page's zoom. Printing sets --pz to 1 and --gapk to 0 (no desk). */
const gapHeight = (units: number) => `max(0px, calc((${units.toFixed(2)} + ${PAGE_GAP} * var(--gapk, 1)) * var(--pz) * 1px))`;

function gapWidget(units: number): HTMLElement {
  const d = document.createElement("span");
  d.className = "page-gap";
  d.style.height = gapHeight(units);
  d.contentEditable = "false";
  return d;
}

/** A page break the layout found: a spacer before `pos`, or (with `rowEnd`) a table row carried onto the next sheet. */
interface Break { pos: number; rowEnd?: number; units: number }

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

/** A page never ends in a table, picture or page break: there's always a paragraph after, to type in. */
const trailing = new Plugin({
  appendTransaction: (trs, _old, state) => {
    if (!trs.some((t) => t.docChanged)) return null;
    const last = state.doc.lastChild;
    return last && (last.type === N.table || last.type === N.image || last.type === N.page_break)
      ? state.tr.insert(state.doc.content.size, N.paragraph.create()) : null;
  },
});

function plugins() {
  return [
    tableEditing(), typing, shortcuts, keymap(baseKeymap), history(), dropCursor({ color: "var(--accent)", width: 2 }), gapCursor(),
    findPlugin, pagesPlugin, trailing,
  ];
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
  /** The headers, footers and page numbers. */
  private marks: HTMLElement;
  private marksKey = "";
  /** The small card under a link the cursor is in (open, edit, remove). */
  private card: HTMLElement;
  private cardFor = "";
  /** How many sheets the page fills (1 when pageless). */
  pages = 1;
  private pageTimer = 0;
  private lastBreaks = "";
  private lookKey = "";
  private toolNodes: HTMLElement[] | null = null;
  private sizeInput: HTMLInputElement | null = null;
  /** Where each page was scrolled to, so switching tabs comes back to the same place. */
  private scrolls = new WeakMap<Book, number>();
  private frame = 0;
  private outlineTimer = 0;
  private outlineDoc: PMNode | null = null;

  constructor(host: HTMLElement, private hooks: PageHooks) {
    this.seps = el("div", { class: "page-seps", "aria-hidden": "true" });
    this.marks = el("div", { class: "page-marks", "aria-hidden": "true" });
    this.card = el("div", { class: "link-card", hidden: "" });
    this.card.addEventListener("mousedown", (e) => e.preventDefault()); // keep the cursor in the text
    this.paper = el("div", { class: "paper" }, this.seps, this.marks, this.card);
    this.outline = el("nav", { class: "page-outline", "aria-label": "Outline", hidden: "" });
    this.root = el("div", { id: "page-view", hidden: "" }, this.paper);
    host.append(this.root, this.outline);
    this.view = new EditorView(this.paper, {
      state: EditorState.create({ schema }),
      attributes: { class: "page-text", spellcheck: "true", "aria-label": "Page" },
      nodeViews: {
        check_item: (node, view, getPos) => new CheckItemView(node, view, getPos),
        image: (node, view, getPos) => new ImageView(node, view, getPos, () => this.paginateSoon()),
        table: (node, view, getPos) => new TableView(node, view, getPos, () => this.zoom),
      },
      dispatchTransaction: (tr) => this.apply(tr),
      handleKeyDown: (_v, e) => {
        if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") { e.preventDefault(); this.linkDialog(); return true; }
        return false;
      },
      // Ctrl+click (Cmd+click on a Mac) opens a link, as in Docs and Word.
      handleClick: (_v, _pos, e) => {
        if (!(e.metaKey || e.ctrlKey)) return false;
        const a = (e.target as HTMLElement).closest?.("a[href]");
        const href = a && safeHref(a.getAttribute("href"));
        if (!href) return false;
        this.open(href);
        return true;
      },
      handlePaste: (_v, e) => this.paste(e),
      handleDrop: (_v, e, _slice, moved) => !moved && this.drop(e as DragEvent),
    });
    // A link is never followed by clicking it in the text (only Ctrl+click or the link card opens it).
    this.view.dom.addEventListener("click", (e) => { if ((e.target as HTMLElement).closest("a")) e.preventDefault(); }, true);
    this.view.dom.addEventListener("contextmenu", (e) => this.contextMenu(e));
    this.view.dom.addEventListener("focus", () => this.placeCard());
    this.view.dom.addEventListener("blur", () => this.placeCard());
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
    // Pressing in the blank space beside or below the text (past the end of
    // a short line, a centred line's sides, under the last paragraph) works
    // as on the margins: the cursor goes to the nearest place, and a drag
    // from there selects. The browser itself won't start a selection there.
    this.view.dom.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || e.detail !== 1) return;
      if (this.blankAt(e)) {
        e.preventDefault();
        e.stopImmediatePropagation(); // ProseMirror's own handling would undo this on mouseup
        const hit = this.view.posAtCoords({ left: e.clientX, top: e.clientY });
        const st = this.view.state;
        const $p = hit ? st.doc.resolve(hit.pos) : null;
        const at = $p ? Selection.near($p) : Selection.atEnd(st.doc);
        this.view.focus();
        this.view.dispatch(st.tr.setSelection(e.shiftKey ? TextSelection.between(st.selection.$anchor, at.$head) : at));
        this.dragSelect(e, true);
        return;
      }
      if (!e.shiftKey) this.dragSelect(e, false);
    }, true);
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

  /** Whether a press in the text is on blank space (no text there, and not a picture, table or tick box). */
  private blankAt(e: MouseEvent): boolean {
    const t = e.target as HTMLElement;
    if (t.closest(".page-img, .tick, table, a")) return false;
    const hit = this.view.posAtCoords({ left: e.clientX, top: e.clientY });
    if (!hit) return true;
    const sel = this.view.state.selection;
    if (!sel.empty && hit.pos >= sel.from && hit.pos <= sel.to) return false; // dragging the selection itself
    const $p = this.view.state.doc.resolve(hit.pos);
    if (!$p.parent.inlineContent) return false;
    const dom = this.view.nodeDOM($p.before());
    if (!(dom instanceof HTMLElement)) return false;
    // On the text itself (any of its line boxes), the browser has it.
    const range = document.createRange();
    range.selectNodeContents(dom);
    const x = e.clientX, y = e.clientY;
    return ![...range.getClientRects()].some((r) => r.width > 0 && x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 1 && y <= r.bottom + 1);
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
      this.placeCard();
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

  /* ------------------------------ links ------------------------------ */

  private open(href: string) {
    openUrl(href).catch((e) => toast(`Couldn't open the link: ${e instanceof Error ? e.message : String(e)}`, true));
  }

  /** Add or change the link at the cursor (Ctrl+K): its text, and where it goes. */
  linkDialog() {
    if (!this.showing) return;
    const state = this.view.state;
    const cur = linkAt(state);
    const { from, to, empty } = state.selection;
    const range = empty && cur ? cur : { from, to };
    const oneLine = state.doc.resolve(range.from).sameParent(state.doc.resolve(range.to));
    const text0 = state.doc.textBetween(range.from, range.to, " ");
    const textIn = el("input", { class: "field", type: "text", value: text0, placeholder: "Text to show", spellcheck: "false" }) as HTMLInputElement;
    const urlIn = el("input", { class: "field", type: "text", value: cur?.href.replace(/^mailto:/, "") ?? "", placeholder: "Web address or email", spellcheck: "false", autocapitalize: "off", autocorrect: "off" }) as HTMLInputElement;
    const row = (label: string, input: HTMLElement) => el("label", { class: "row" }, el("span", { text: label }), input);
    const body = el("div", { class: "page-form" }, ...(oneLine ? [row("Text", textIn)] : []), row("Link", urlIn));
    urlIn.addEventListener("input", () => urlIn.classList.remove("bad"));
    formDialog(cur ? "Edit link" : "Add link", body, "Apply", () => {
      const href = hrefFromInput(urlIn.value);
      if (!href) { urlIn.classList.add("bad"); urlIn.focus(); return false; }
      const text = oneLine ? (textIn.value.trim() ? textIn.value : (text0 || urlIn.value.trim())) : undefined;
      if (range.from === range.to && !text) { urlIn.focus(); return false; }
      this.run(setLink(href, text));
      return true;
    }, () => this.view.focus());
    (text0 || !oneLine ? urlIn : textIn).focus();
  }

  /** The link card: under a link the cursor is in, while the page has the focus. */
  private placeCard() {
    const state = this.view.state;
    const link = this.showing && this.view.hasFocus() && state.selection instanceof TextSelection ? linkAt(state) : null;
    if (!link) { if (!this.card.hidden) { this.card.hidden = true; this.cardFor = ""; } return; }
    const key = `${link.from}:${link.href}`;
    if (key !== this.cardFor) {
      this.cardFor = key;
      const shown = link.href.replace(/^mailto:/, "").replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
      const go = el("button", { class: "go", title: link.href }, el("span", { text: shown }));
      go.addEventListener("click", () => this.open(link.href));
      const edit = el("button", { text: "Edit", title: keys("Edit link (Ctrl+K)") });
      edit.addEventListener("click", () => this.linkDialog());
      const remove = el("button", { text: "Remove", title: "Remove link" });
      remove.addEventListener("click", () => this.run(setLink(null)));
      this.card.replaceChildren(go, edit, remove);
    }
    const at = this.view.coordsAtPos(link.from), box = this.paper.getBoundingClientRect();
    this.card.hidden = false;
    const w = this.card.offsetWidth;
    this.card.style.left = `${Math.max(4, Math.min(at.left - box.left, this.paper.clientWidth - w - 4))}px`;
    this.card.style.top = `${at.bottom - box.top + 6}px`;
  }

  /* ------------------------------ pictures ------------------------------ */

  /** Put pictures in at the cursor (from the Insert menu, a paste or a drop). */
  async insertImages(files: Blob[]) {
    if (!this.showing) return;
    for (const f of files) {
      let img: { url: string };
      try { img = await loadImage(f); } catch { toast("That picture couldn't be opened", true); continue; }
      if (!safeImageUrl(img.url) || img.url.length > MAX_IMAGE_CHARS) { toast("That picture can't go in a document", true); continue; }
      const tr = insertBlock(this.view.state, N.image.create({ src: img.url, alt: "", width: null, align: "center" }));
      if (tr) this.view.dispatch(tr.scrollIntoView());
    }
    this.view.focus();
  }

  private pickImages() {
    const input = el("input", { type: "file", accept: IMAGE_TYPES, multiple: "" }) as HTMLInputElement;
    input.addEventListener("change", () => { if (input.files?.length) void this.insertImages([...input.files]); });
    input.click();
  }

  /** Pasting: pictures go in as pictures; a web address pasted over some text links it. */
  private paste(e: ClipboardEvent): boolean {
    const cd = e.clipboardData;
    if (!cd) return false;
    const files = [...cd.files].filter((f) => f.type.startsWith("image/"));
    if (files.length && !/<img[^>]+src="data:image\//i.test(cd.getData("text/html"))) { void this.insertImages(files); return true; }
    const text = cd.getData("text/plain").trim();
    if (!this.view.state.selection.empty && /^\S+$/.test(text) && /^(https?:\/\/|mailto:|www\.)/i.test(text)) {
      const href = hrefFromInput(text);
      if (href) { this.run(setLink(href)); return true; }
    }
    return false;
  }

  /** Pictures dragged in from outside (in a browser; in the app, a drop goes through App). */
  private drop(e: DragEvent): boolean {
    const files = [...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith("image/"));
    if (!files.length) return false;
    e.preventDefault();
    const hit = this.view.posAtCoords({ left: e.clientX, top: e.clientY });
    if (hit) this.view.dispatch(this.view.state.tr.setSelection(Selection.near(this.view.state.doc.resolve(hit.pos))));
    void this.insertImages(files);
    return true;
  }

  /** A picture's description, read out by screen readers and kept when copied. */
  private altDialog(pos: number) {
    const node = this.view.state.doc.nodeAt(pos);
    if (!node || node.type !== N.image) return;
    const input = el("input", { class: "field", type: "text", value: node.attrs.alt, placeholder: "What the picture shows", maxlength: "1000" }) as HTMLInputElement;
    formDialog("Picture description", el("div", { class: "page-form" }, el("label", { class: "row" }, el("span", { text: "Description" }), input)), "Apply", () => {
      const cur = this.view.state.doc.nodeAt(pos);
      if (cur?.type === N.image) this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { ...cur.attrs, alt: input.value.slice(0, 1000) }));
      return true;
    }, () => this.view.focus());
    input.select();
  }

  /* ------------------------------ menus ------------------------------ */

  /** Right-click: table, picture and link commands (elsewhere, the system's menu, for spelling). */
  private contextMenu(e: MouseEvent) {
    const target = e.target as HTMLElement;
    const hit = this.view.posAtCoords({ left: e.clientX, top: e.clientY });
    const img = target.closest(".page-img");
    const items: MenuItem[] = [];
    if (img) {
      const pos = this.view.posAtDOM(img, 0);
      const node = this.view.state.doc.nodeAt(pos);
      if (!node || node.type !== N.image) return;
      this.view.dispatch(this.view.state.tr.setSelection(NodeSelection.create(this.view.state.doc, pos)));
      const set = (change: Attrs) => () => { const cur = this.view.state.doc.nodeAt(pos); if (cur) this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { ...cur.attrs, ...change })); this.view.focus(); };
      items.push(
        { label: "Original size", checked: node.attrs.width === null, action: set({ width: null }) },
        { label: "Full width", checked: node.attrs.width === 1, action: set({ width: 1 }) },
        "sep",
        { label: "Align left", checked: node.attrs.align === "left", action: set({ align: "left" }) },
        { label: "Centre", checked: node.attrs.align === "center", action: set({ align: "center" }) },
        { label: "Align right", checked: node.attrs.align === "right", action: set({ align: "right" }) },
        "sep",
        { label: "Description…", action: () => this.altDialog(pos) },
        { label: "Delete picture", action: () => { this.view.dispatch(this.view.state.tr.delete(pos, pos + node.nodeSize)); this.view.focus(); } },
      );
    } else if (hit && this.cellAt(hit.pos)) {
      // Right-clicking a cell outside the selected ones moves the cursor there first.
      const st = this.view.state;
      const inSel = st.selection instanceof CellSelection
        ? (() => { let yes = false; st.selection.forEachCell((_c, p) => { if (p < hit.pos && hit.pos < p + _c.nodeSize) yes = true; }); return yes; })()
        : st.selection.from <= hit.pos && hit.pos <= st.selection.to;
      if (!inSel) this.view.dispatch(st.tr.setSelection(TextSelection.near(st.doc.resolve(hit.pos))));
      const s = this.view.state;
      const c = (cmd: Command) => ({ disabled: !cmd(s), action: () => this.run(cmd) });
      items.push(
        { label: "Insert row above", ...c(addRowBefore) },
        { label: "Insert row below", ...c(addRowAfter) },
        { label: "Insert column left", ...c(addColumnBefore) },
        { label: "Insert column right", ...c(addColumnAfter) },
        "sep",
        { label: "Merge cells", ...c(mergeCells) },
        { label: "Split cell", ...c(splitCell) },
        { label: "Header row", checked: this.headerRow(), ...c(toggleHeaderRow) },
        "sep",
        { label: "Delete row", ...c(deleteRow) },
        { label: "Delete column", ...c(deleteColumn) },
        { label: "Delete table", ...c(deleteTable) },
      );
    }
    const link = target.closest("a[href]");
    const href = link && safeHref(link.getAttribute("href"));
    if (href) {
      if (hit && !items.length) this.view.dispatch(this.view.state.tr.setSelection(TextSelection.create(this.view.state.doc, hit.pos)));
      if (items.length) items.push("sep");
      items.push(
        { label: "Open link", action: () => this.open(href) },
        { label: "Edit link…", key: keys("Ctrl+K"), action: () => this.linkDialog() },
        { label: "Copy link", action: () => { void navigator.clipboard?.writeText(href.replace(/^mailto:/, "")); } },
        { label: "Remove link", action: () => this.run(setLink(null)) },
      );
    }
    if (!items.length) return;
    e.preventDefault();
    showMenu(items, e.clientX, e.clientY);
  }

  /** The table cell a position is in, if any. */
  private cellAt(pos: number): boolean {
    const $p = this.view.state.doc.resolve(pos);
    for (let d = $p.depth; d > 0; d--) { const t = $p.node(d).type; if (t === N.table_cell || t === N.table_header) return true; }
    return false;
  }

  /** Whether the table the cursor is in has a header row. */
  private headerRow(): boolean {
    const { $from } = this.view.state.selection;
    for (let d = $from.depth; d > 0; d--) {
      if ($from.node(d).type === N.table) { let all = true; $from.node(d).firstChild?.forEach((c) => { if (c.type !== N.table_header) all = false; }); return all; }
    }
    return false;
  }

  /** The Insert menu: table, page break, divider (pictures and links have their own buttons). */
  private insertMenu(b: HTMLElement) {
    const r = b.getBoundingClientRect();
    const inTable = isInTable(this.view.state);
    b.classList.add("open");
    showMenu([
      { label: "Table", disabled: inTable, children: [[2, 2], [3, 3], [4, 4], [3, 5], [5, 3], [6, 4], [8, 6]].map(([rows, cols]) => ({
        label: `${cols} × ${rows}`, action: () => this.run(insertTable(rows, cols)),
      })) },
      "sep",
      { label: "Page break", key: keys("Ctrl+Enter"), action: () => this.run(insertPageBreak) },
      { label: "Divider", action: () => this.run(insertRule) },
    ], r.left, r.bottom + 4, () => b.classList.remove("open"));
  }

  /** The header and footer: a line of text at the top and foot of every page, and page numbers. */
  hfDialog() {
    if (!this.showing) return;
    const hf = hfOf(this.view.state.doc);
    const text = (v: string, ph: string) => el("input", { class: "field", type: "text", value: v, placeholder: ph, maxlength: String(MAX_HF_CHARS) }) as HTMLInputElement;
    const head = text(hf.header, "None"), foot = text(hf.footer, "None");
    const nums = el("select", { class: "field" }) as HTMLSelectElement;
    for (const [v, label] of [["none", "None"], ["header-right", "Top right"], ["footer-center", "Bottom centre"], ["footer-right", "Bottom right"]] as const) {
      nums.append(el("option", { value: v, text: label, ...(hf.numbers === v ? { selected: "" } : {}) }));
    }
    const skip = el("input", { type: "checkbox", ...(hf.skipFirst ? { checked: "" } : {}) }) as HTMLInputElement;
    const row = (label: string, input: HTMLElement) => el("label", { class: "row" }, el("span", { text: label }), input);
    const body = el("div", { class: "page-form" },
      row("Header", head), row("Footer", foot), row("Page numbers", nums),
      el("label", { class: "check" }, skip, el("span", { text: "Not on the first page" })));
    formDialog("Header and footer", body, "Apply", () => {
      const next: HeaderFooter = {
        header: head.value.replace(/[\r\n]+/g, " ").slice(0, MAX_HF_CHARS), footer: foot.value.replace(/[\r\n]+/g, " ").slice(0, MAX_HF_CHARS),
        numbers: nums.value as HeaderFooter["numbers"], skipFirst: skip.checked,
      };
      if (JSON.stringify(next) !== JSON.stringify(hf)) this.run((state, dispatch) => { dispatch?.(state.tr.setDocAttribute("hf", next)); return true; });
      return true;
    }, () => this.view.focus());
    head.focus();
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
   * paragraph after it; a table splits between rows; a page break starts a
   * new sheet; a single line taller than a sheet is left to run on.
   * `z` is the zoom to measure at (1 when getting ready to print).
   */
  private paginate(z = this.zoom) {
    if (!this.showing) return;
    const state = this.view.state;
    const setup = setupOf(state.doc);
    const { h, m } = paperOf(setup);
    // A sheet's text area; text has to fit a pixel inside it, so rounding
    // can never push a line onto the next sheet when printing.
    const full = (h - 2 * m) * z, slack = z;
    const breaks: Break[] = [];
    let sheets = 1;
    // The paper's width and margins first: they decide where the lines wrap.
    this.layoutPaper(setup, this.pages);
    if (!setup.pageless) {
      const top0 = this.view.dom.getBoundingClientRect().top;
      const gaps = [...this.view.dom.querySelectorAll<HTMLElement>(".page-gap")].map((g) => { const r = g.getBoundingClientRect(); return { top: r.top - top0, h: r.height }; });
      // Rows carried onto the next sheet: their gap is padding at the top of their cells.
      for (const row of this.view.dom.querySelectorAll<HTMLElement>("tr.row-gap")) {
        gaps.push({ top: row.getBoundingClientRect().top - top0, h: (Number(row.dataset.gap) + PAGE_GAP) * z });
      }
      const nat = (y: number) => { let less = 0; for (const g of gaps) if (g.top + g.h <= y + 0.5) less += g.h; return y - less; };
      const isGap = (r: DOMRect) => gaps.some((g) => Math.abs(r.top - top0 - g.top) < 1 && Math.abs(r.height - g.h) < 1);
      let start = 0;
      const end = () => start + full - slack;
      // Past a picture or row taller than a sheet, which runs on over the
      // next one(s): catch up to the sheet this point is on.
      const sheet = (h + PAGE_GAP) * z;
      const catchUp = (y: number) => { while (y >= start + sheet) { start += sheet; sheets++; } };
      let heading: { pos: number; top: number } | null = null;
      let force = false;
      const breakAt = (pos: number, top: number, rowEnd?: number) => {
        breaks.push({ pos, rowEnd, units: (start + full - top) / z + 2 * m });
        start = top;
        sheets++;
      };
      const measure = (pos: number) => {
        const dom = this.view.nodeDOM(pos);
        if (!(dom instanceof HTMLElement)) return null;
        const r = dom.getBoundingClientRect();
        const top = nat(r.top - top0);
        catchUp(top);
        return { dom, top, bottom: nat(r.bottom - top0) };
      };
      state.doc.descendants((node, pos) => {
        if (node.type === N.table) {
          const t = measure(pos);
          if (!t) return false;
          if (force) { force = false; if (t.top > start + 0.5) breakAt(blockAnchor(state.doc, pos), t.top); }
          node.forEach((row, off) => {
            const rpos = pos + 1 + off;
            const r = measure(rpos);
            if (!r || r.bottom <= end() + 0.05 || r.top <= start + 0.5) return;
            if (off === 0) {
              // The whole table moves on (with the heading before it).
              if (heading && heading.top > start + 0.5) breakAt(heading.pos, heading.top);
              else if (t.top > start + 0.5) breakAt(blockAnchor(state.doc, pos), t.top);
            } else breakAt(rpos, r.top, rpos + row.nodeSize);
          });
          heading = null;
          return false;
        }
        if (!node.isTextblock && !node.isAtom) return true;
        const b = measure(pos);
        if (!b) return false;
        const { dom, top, bottom } = b;
        if (force) { force = false; if (top > start + 0.5) breakAt(blockAnchor(state.doc, pos), top); }
        if (node.type === N.page_break) { force = true; heading = null; return false; }
        const before = () => {
          if (heading && heading.top > start + 0.5) breakAt(heading.pos, heading.top); // keep a heading with what follows it
          else if (top > start + 0.5) breakAt(blockAnchor(state.doc, pos), top);
        };
        if (bottom > end() + 0.05) {
          const lines = node.isTextblock ? lineBoxes(dom, isGap) : [];
          if (!lines.length) before();
          lines.forEach((l, i) => {
            const lt = nat(l.top - top0), lb = nat(l.bottom - top0);
            catchUp(lt);
            if (lb <= end() + 0.05 || lt <= start + 0.5) return;
            if (i === 0) { before(); return; }
            const hit = this.view.posAtCoords({ left: l.left + 1, top: (l.top + l.bottom) / 2 });
            if (hit && hit.pos > pos && hit.pos < pos + node.nodeSize - 1) breakAt(hit.pos, lt);
          });
        }
        heading = node.type === N.heading ? { pos: blockAnchor(state.doc, pos), top } : null;
        return false;
      });
      // And the sheets the last of it runs on over.
      const tail = this.view.dom.lastElementChild;
      const last = tail ? nat(tail.getBoundingClientRect().bottom - top0) : 0;
      while (last > start + full + m * z) { start += sheet; sheets++; }
    }
    const n = sheets;
    this.layoutPaper(setup, n);
    const key = breaks.map((b) => `${b.pos}:${b.rowEnd ?? ""}:${b.units.toFixed(1)}`).join(",");
    if (key !== this.lastBreaks) {
      this.lastBreaks = key;
      const set = DecorationSet.create(state.doc, breaks.map((b) => b.rowEnd !== undefined
        ? Decoration.node(b.pos, b.rowEnd, { class: "row-gap", style: `--row-gap: ${gapHeight(b.units)}`, "data-gap": b.units.toFixed(2) })
        : Decoration.widget(b.pos, () => gapWidget(b.units), { side: -1, key: `gap${b.units.toFixed(1)}`, ignoreSelection: true })));
      this.view.dispatch(state.tr.setMeta(pagesKey, set).setMeta("addToHistory", false));
    }
    if (n !== this.pages) { this.pages = n; this.hooks.onUpdate(); }
  }

  /**
   * Get ready to print: lay the pages out at 100% (as they'll print, so a
   * line that wraps a hair differently at another zoom can't move a break),
   * and say the paper's size (CSS pixels) for the print dialog.
   */
  preparePrint(): { w: number; h: number } {
    const setup = setupOf(this.view.state.doc);
    if (this.showing && !setup.pageless) {
      clearTimeout(this.pageTimer);
      this.root.style.setProperty("--pz", "1");
      this.paginate(1);
      this.root.style.setProperty("--pz", String(this.zoom));
    }
    const { w, h } = paperOf(setup);
    return { w, h };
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
    this.drawMarks(hfOf(this.view.state.doc), setup, n);
    // Printing uses the same paper; the page draws its own margins (pageless pages flow onto the printer's).
    let print = document.getElementById("page-print") as HTMLStyleElement | null;
    if (!print) { print = document.createElement("style"); print.id = "page-print"; document.head.append(print); }
    const css = `@page { size: ${w}px ${h}px; margin: ${setup.pageless ? m : 0}px; }`;
    if (print.textContent !== css) print.textContent = css;
  }

  /** The header, footer and page number on every sheet (drawn over the paper, in its margins). */
  private drawMarks(hf: HeaderFooter, setup: PageSetup, n: number) {
    const { h, m } = paperOf(setup);
    const key = `${JSON.stringify(hf)}|${n}|${h}|${m}|${setup.pageless}`;
    if (key === this.marksKey) return;
    this.marksKey = key;
    const out: HTMLElement[] = [];
    if (!setup.pageless && (hf.header || hf.footer || hf.numbers !== "none")) {
      const line = (cls: string, i: number, top: number, text: string, num: "" | "center" | "right") => {
        const d = el("div", { class: `page-mark ${cls}` },
          el("span", { class: "l", text }), el("span", { class: "c", text: num === "center" ? String(i + 1) : "" }), el("span", { class: "r", text: num === "right" ? String(i + 1) : "" }));
        d.style.top = `calc((${i} * (${h} + ${PAGE_GAP} * var(--gapk, 1)) + ${top}) * var(--pz) * 1px)`;
        return d;
      };
      for (let i = hf.skipFirst ? 1 : 0; i < n; i++) {
        if (hf.header || hf.numbers === "header-right") out.push(line("head", i, 0, hf.header, hf.numbers === "header-right" ? "right" : ""));
        if (hf.footer || hf.numbers.startsWith("footer")) out.push(line("foot", i, h - m, hf.footer, hf.numbers === "footer-center" ? "center" : hf.numbers === "footer-right" ? "right" : ""));
      }
    }
    this.marks.replaceChildren(...out);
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
      "sep",
      { label: "Header and footer…", disabled: s.pageless, action: () => this.hfDialog() },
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
    // Font size as in Docs: type a size, or step it with − and +; clicking the number lists the usual sizes.
    const sizeInput = el("input", { class: "size-input page-size", type: "text", inputmode: "decimal", value: "11", "aria-label": "Font size", title: keys("Font size (Ctrl+Shift+. / Ctrl+Shift+,)") }) as HTMLInputElement;
    this.sizeInput = sizeInput;
    const applySize = (v: number) => {
      if (!Number.isFinite(v) || v <= 0) { this.refresh(); this.view.focus(); return; }
      this.run(setSize(Math.min(400, Math.max(4, Math.round(v * 2) / 2))));
    };
    sizeInput.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); applySize(Number(sizeInput.value)); }
      else if (e.key === "Escape") { e.preventDefault(); this.refresh(); this.view.focus(); }
    });
    sizeInput.addEventListener("focus", () => sizeInput.select());
    sizeInput.addEventListener("click", () => {
      const r = sizeInput.getBoundingClientRect();
      const now = fontAt(this.view.state).size;
      showMenu(PAGE_SIZES.map((pt) => ({ label: String(pt), checked: pt === now, action: () => this.run(setSize(pt)) })), r.left, r.bottom + 4);
    });
    sizeInput.addEventListener("blur", () => this.refresh());
    const sizeMinus = toolButton({ icon: "minus", title: keys("Decrease font size (Ctrl+Shift+,)"), onClick: () => this.run(stepSize(-1)) });
    const sizePlus = toolButton({ icon: "plus", title: keys("Increase font size (Ctrl+Shift+.)"), onClick: () => this.run(stepSize(1)) });
    // Alignment, as in Docs: one button showing the current alignment, opening a row of the four.
    const alignBtn = toolButton({ icon: "alignL", caret: true, title: "Align and indent", onClick: (b) => {
      const s = this.view.state;
      const picked = s.selection instanceof NodeSelection ? s.selection.node : null;
      const cur = picked?.type === N.image ? picked.attrs.align as Align : alignOf(s.selection.$from.parent.attrs);
      const row = el("div", { class: "icon-row" });
      let close = () => {};
      for (const [v, ic, label] of ALIGNS) {
        const btn = el("button", { class: "tb" + (cur === v ? " on" : ""), title: keys(label), "aria-label": label }, icon(ic));
        btn.addEventListener("mousedown", (e) => e.preventDefault());
        btn.addEventListener("click", () => { close(); this.run(setAlign(v)); });
        row.append(btn);
      }
      close = showPopover(b, row);
    } });
    // Lists, as in Docs: the button toggles the list, its arrow picks the kind.
    const listBtn = toolButton({ icon: "listBullet", title: keys("Bulleted list (Ctrl+Shift+8)"), onClick: () => {
      const cur = listAt(this.view.state)?.list.type;
      this.run(toggleList(cur === N.ordered_list ? N.ordered_list : N.bullet_list));
    } });
    const listMenu = toolButton({ caret: true, title: "List options", onClick: (b) => {
      const r = b.getBoundingClientRect();
      const cur = listAt(this.view.state)?.list.type ?? null;
      b.classList.add("open");
      showMenu([
        { label: "Bulleted list", key: keys("Ctrl+Shift+8"), checked: cur === N.bullet_list, action: () => this.run(toggleList(N.bullet_list)) },
        { label: "Numbered list", key: keys("Ctrl+Shift+7"), checked: cur === N.ordered_list, action: () => this.run(toggleList(N.ordered_list)) },
        // Not built yet.
        { label: "Lettered list", disabled: true, action: () => {} },
      ], r.left, r.bottom + 4, () => b.classList.remove("open"));
    } });
    listMenu.el.classList.add("split-caret");
    const zoomBtn = toolButton({ text: this.zoomText(), caret: true, title: keys("Zoom (Ctrl+= / Ctrl+-)"), onClick: (b) => {
      const r = b.getBoundingClientRect();
      b.classList.add("open");
      this.zoomMenu(r.left, r.bottom + 4, () => b.classList.remove("open"));
    } });
    zoomBtn.el.classList.add("zoom-btn");
    const spacingBtn = toolButton({ icon: "lineSpacing", title: "Line and paragraph spacing", onClick: (b) => {
      const r = b.getBoundingClientRect();
      const p = this.view.state.selection.$from.parent;
      const now = spacingOf(p.attrs);
      const isPara = p.type === N.paragraph;
      const style = stylesOf(this.view.state.doc).body;
      // Space before and after: the style's (Normal text's), unless picked for these paragraphs.
      const space = (k: "before" | "after") => [
        { label: `Default (${style[k]} pt)`, checked: isPara && p.attrs[k] === null, action: () => this.run(setParaAttrs({ [k]: null })) },
        "sep" as const,
        ...SPACES.map((pt) => ({ label: `${pt} pt`, checked: isPara && p.attrs[k] === pt, action: () => this.run(setParaAttrs({ [k]: pt })) })),
      ];
      b.classList.add("open");
      showMenu([
        ...SPACINGS.map((v) => ({
          label: v === "1" ? "Single" : v === "2" ? "Double" : v, checked: v === now,
          action: () => this.run(setSpacing(v)),
        })),
        "sep",
        { label: "Space before", disabled: !isPara, children: space("before") },
        { label: "Space after", disabled: !isPara, children: space("after") },
      ], r.left, r.bottom + 4, () => b.classList.remove("open"));
    } });
    // In Google Docs' order.
    this.toolNodes = [
      t("undo", toolButton({ icon: "undo", title: keys("Undo (Ctrl+Z)"), onClick: () => this.run(undo) })),
      t("redo", toolButton({ icon: "redo", title: keys("Redo (Ctrl+Y)"), onClick: () => this.run(redo) })),
      // Not built yet.
      toolButton({ icon: "spellcheck", title: "Spelling and grammar check (coming soon)", onClick: () => {} }).el,
      t("zoom", zoomBtn),
      divider(),
      t("style", styleBtn),
      divider(),
      t("font", fontBtn),
      divider(),
      el("div", { class: "stepper page-stepper" }, t("sizeMinus", sizeMinus), sizeInput, t("sizePlus", sizePlus)),
      divider(),
      t("bold", toolButton({ icon: "bold", title: keys("Bold (Ctrl+B)"), onClick: () => this.run(toggleMark(M.strong)) })),
      t("italic", toolButton({ icon: "italic", title: keys("Italic (Ctrl+I)"), onClick: () => this.run(toggleMark(M.em)) })),
      t("underline", toolButton({ icon: "underline", title: keys("Underline (Ctrl+U)"), onClick: () => this.run(toggleMark(M.underline)) })),
      t("strike", toolButton({ icon: "strike", title: keys("Strikethrough (Ctrl+Shift+X)"), onClick: () => this.run(toggleMark(M.strike)) })),
      t("color", toolButton({ icon: "textColor", title: "Text colour", onClick: (b) => this.palette(b, M.color) })),
      t("highlight", toolButton({ icon: "highlighter", title: "Highlight colour", onClick: (b) => this.palette(b, M.highlight) })),
      divider(),
      t("link", toolButton({ icon: "link", title: keys("Insert link (Ctrl+K)"), onClick: () => this.linkDialog() })),
      // Not built yet.
      toolButton({ icon: "comment", title: "Add comment (coming soon)", onClick: () => {} }).el,
      t("image", toolButton({ icon: "image", title: "Insert picture", onClick: () => this.pickImages() })),
      divider(),
      t("align", alignBtn),
      t("spacing", spacingBtn),
      el("div", { class: "split" }, t("list", listBtn), t("listMenu", listMenu)),
      t("checks", toolButton({ icon: "checklist", title: keys("Checklist (Ctrl+Shift+9)"), onClick: () => this.run(toggleList(N.check_list)) })),
      t("outdent", toolButton({ icon: "indentLess", title: "Decrease indent (Shift+Tab)", onClick: () => this.run(this.outdentCmd()) })),
      t("indent", toolButton({ icon: "indentMore", title: "Increase indent (Tab)", onClick: () => this.run(this.indentCmd()) })),
      divider(),
      t("quote", toolButton({ icon: "quote", title: "Quote", onClick: () => this.run(inside(this.view.state, N.blockquote) ? lift : wrapIn(N.blockquote)) })),
      t("insert", toolButton({ icon: "plus", caret: true, title: "Insert a table, page break or divider", onClick: (b) => this.insertMenu(b) })),
      t("clear", toolButton({ icon: "clearFormat", title: keys("Clear formatting (Ctrl+\\)"), onClick: () => this.run(clearFormatting) })),
      grow(),
      t("setup", toolButton({ icon: "page", title: "Page setup", onClick: (b) => this.setupMenu(b) })),
      t("find", toolButton({ icon: "search", title: keys("Find and replace (Ctrl+F)"), onClick: () => (this.find.isOpen ? this.find.close() : this.find.open(false)) })),
    ];
    this.refresh();
    return this.toolNodes;
  }

  /** The indent buttons: a level in or out in a list, otherwise the paragraph's indent. */
  private indentCmd(): Command { return listAt(this.view.state) ? sinkItem : indentBy(1); }
  private outdentCmd(): Command { return listAt(this.view.state) ? liftItem : indentBy(-1); }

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
    if (this.sizeInput && document.activeElement !== this.sizeInput) this.sizeInput.value = String(f.size);
    tl.sizeMinus.set({ disabled: f.size <= PAGE_SIZES[0] });
    tl.sizePlus.set({ disabled: f.size >= PAGE_SIZES[PAGE_SIZES.length - 1] });
    tl.bold.set({ on: markActive(s, M.strong) });
    tl.italic.set({ on: markActive(s, M.em) });
    tl.underline.set({ on: markActive(s, M.underline) });
    tl.strike.set({ on: markActive(s, M.strike) });
    const c = markHue(s, M.color), h = markHue(s, M.highlight);
    tl.color.set({ swatch: c ? resolveColor(`@${c}`, theme) : null });
    tl.highlight.set({ swatch: h ? resolveColor(hlToken(h, theme), theme) : null });
    const picked = s.selection instanceof NodeSelection ? s.selection.node : null;
    const a = picked?.type === N.image ? picked.attrs.align as Align : alignOf(s.selection.$from.parent.attrs);
    tl.align.set({ icon: ALIGNS.find(([v]) => v === a)?.[1] ?? "alignL" });
    const list = listAt(s)?.list.type ?? null;
    tl.list.set({ on: list === N.bullet_list || list === N.ordered_list, icon: list === N.ordered_list ? "listNumber" : "listBullet" });
    tl.checks.set({ on: list === N.check_list });
    const para = plainPara(s);
    tl.outdent.set({ disabled: list ? false : !(para && (para.attrs.indent as number) > 0) });
    tl.indent.set({ disabled: list ? !sinkItem(s) : !(para && (para.attrs.indent as number) < MAX_INDENT) });
    tl.quote.set({ on: inside(s, N.blockquote) });
  }
}

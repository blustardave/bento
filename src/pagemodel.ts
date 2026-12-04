/**
 * Bento Pages: what a page can hold, and its contents in a Book.
 *
 * A page is a ProseMirror document. The schema is deliberately small:
 * paragraphs (with an alignment and line spacing) and headings (with an
 * alignment), quotes, bulleted,
 * numbered and check lists, dividers and line breaks; bold, italic,
 * underline, strikethrough, text colour and highlight (named palette
 * colours, so they suit every theme). No links, images or raw HTML yet, so
 * nothing in a page can reach out of it. Everything read from a file goes through the schema
 * (`Node.fromJSON` refuses unknown kinds of content) and attributes are
 * checked against short whitelists.
 *
 * This file has no editor UI (that's pages.ts), so the file format and the
 * tests can use it without a page on screen.
 */
import { Schema, Node as PMNode, type NodeSpec, type MarkSpec, type Attrs } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { addListNodes } from "prosemirror-schema-list";
import type { PageContent } from "./doc";

export type Align = "left" | "center" | "right" | "justify";
const ALIGNS = new Set<string>(["left", "center", "right", "justify"]);
const align = (v: unknown): Align => (typeof v === "string" && ALIGNS.has(v) ? (v as Align) : "left");
const alignStyle = (a: unknown) => (align(a) === "left" ? {} : { style: `text-align: ${align(a)}` });
const alignFromDOM = (dom: HTMLElement) => align(dom.style.textAlign);

/** Line spacing, per paragraph: one of a few fixed steps (1.5 unless picked). */
export const SPACINGS = ["1", "1.15", "1.5", "2"] as const;
export type Spacing = (typeof SPACINGS)[number];
export const DEFAULT_SPACING: Spacing = "1.5";
const spacing = (v: unknown): Spacing => (SPACINGS as readonly unknown[]).includes(v) ? (v as Spacing) : DEFAULT_SPACING;
const spacingFromDOM = (dom: HTMLElement) => spacing(dom.style.lineHeight);
const paraStyle = (n: PMNode) => {
  const css = [align(n.attrs.align) === "left" ? "" : `text-align: ${align(n.attrs.align)}`, spacing(n.attrs.spacing) === DEFAULT_SPACING ? "" : `line-height: ${spacing(n.attrs.spacing)}`].filter(Boolean).join("; ");
  return css ? { style: css } : {};
};

const nodes: Record<string, NodeSpec> = {
  doc: { content: "block+" },
  paragraph: {
    content: "inline*", group: "block",
    attrs: {
      align: { default: "left", validate: (v: unknown) => { if (!ALIGNS.has(v as string)) throw new RangeError("align"); } },
      spacing: { default: DEFAULT_SPACING, validate: (v: unknown) => { if (!(SPACINGS as readonly unknown[]).includes(v)) throw new RangeError("spacing"); } },
    },
    parseDOM: [{ tag: "p", getAttrs: (dom) => ({ align: alignFromDOM(dom as HTMLElement), spacing: spacingFromDOM(dom as HTMLElement) }) }],
    toDOM: (n) => ["p", paraStyle(n), 0],
  },
  heading: {
    content: "inline*", group: "block", defining: true,
    attrs: {
      level: { default: 1, validate: (v: unknown) => { if (v !== 0 && v !== 1 && v !== 2 && v !== 3) throw new RangeError("level"); } },
      align: { default: "left", validate: (v: unknown) => { if (!ALIGNS.has(v as string)) throw new RangeError("align"); } },
    },
    // Level 0 is the page's title.
    parseDOM: [
      { tag: "h1.title", getAttrs: (dom) => ({ level: 0, align: alignFromDOM(dom as HTMLElement) }) },
      ...[1, 2, 3].map((level) => ({ tag: `h${level}`, getAttrs: (dom: HTMLElement | string) => ({ level, align: alignFromDOM(dom as HTMLElement) }) })),
      // Pasted h4–h6 become the smallest heading.
      ...[4, 5, 6].map((l) => ({ tag: `h${l}`, getAttrs: (dom: HTMLElement | string) => ({ level: 3, align: alignFromDOM(dom as HTMLElement) }) })),
    ],
    toDOM: (n) => n.attrs.level === 0
      ? ["h1", { class: "title", ...alignStyle(n.attrs.align) }, 0]
      : [`h${n.attrs.level}`, alignStyle(n.attrs.align), 0],
  },
  blockquote: {
    content: "block+", group: "block", defining: true,
    parseDOM: [{ tag: "blockquote" }],
    toDOM: () => ["blockquote", 0],
  },
  horizontal_rule: {
    group: "block",
    parseDOM: [{ tag: "hr" }],
    toDOM: () => ["hr"],
  },
  text: { group: "inline" },
  hard_break: {
    inline: true, group: "inline", selectable: false,
    parseDOM: [{ tag: "br" }],
    toDOM: () => ["br"],
  },
};

/** The palette (as in sheets: format.ts HUES), by name. Colours themselves live in the stylesheet, per theme. */
export const PAGE_HUES = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"] as const;
const HUE_SET = new Set<string>(PAGE_HUES);
const hueAttr = { validate: (v: unknown) => { if (!HUE_SET.has(v as string)) throw new RangeError("colour"); } };
const hueFrom = (v: string | null) => (v && HUE_SET.has(v) ? { c: v } : false);

const marks: Record<string, MarkSpec> = {
  strong: {
    parseDOM: [
      { tag: "strong" },
      // Google Docs wraps pasted text in <b style="font-weight: normal">.
      { tag: "b", getAttrs: (node) => (node as HTMLElement).style.fontWeight !== "normal" && null },
      { style: "font-weight=400", clearMark: (m) => m.type.name === "strong" },
      { style: "font-weight", getAttrs: (v) => /^(bold(er)?|[5-9]\d{2,})$/.test(v as string) && null },
    ],
    toDOM: () => ["strong", 0],
  },
  em: {
    parseDOM: [{ tag: "i" }, { tag: "em" }, { style: "font-style=italic" }, { style: "font-style=normal", clearMark: (m) => m.type.name === "em" }],
    toDOM: () => ["em", 0],
  },
  underline: {
    parseDOM: [{ tag: "u" }, { style: "text-decoration", getAttrs: (v) => /underline/.test(v as string) && null }],
    toDOM: () => ["u", 0],
  },
  strike: {
    parseDOM: [{ tag: "s" }, { tag: "del" }, { tag: "strike" }, { style: "text-decoration", getAttrs: (v) => /line-through/.test(v as string) && null }],
    toDOM: () => ["s", 0],
  },
  // Only Bento's own colours are kept when pasting (a pasted page's colours
  // wouldn't suit the theme); the colour is a name, drawn by the stylesheet.
  color: {
    attrs: { c: hueAttr },
    parseDOM: [{ tag: "span[data-color]", getAttrs: (dom) => hueFrom((dom as HTMLElement).getAttribute("data-color")) }],
    toDOM: (m) => ["span", { "data-color": m.attrs.c }, 0],
  },
  highlight: {
    attrs: { c: hueAttr },
    parseDOM: [{ tag: "mark[data-hl]", getAttrs: (dom) => hueFrom((dom as HTMLElement).getAttribute("data-hl")) }],
    toDOM: (m) => ["mark", { "data-hl": m.attrs.c }, 0],
  },
};

const base = new Schema({ nodes, marks });
const listNodes = addListNodes(base.spec.nodes, "paragraph block*", "block");
const ordered = listNodes.get("ordered_list")!;
export const schema = new Schema({
  // A numbered list's starting number, checked like everything else.
  nodes: listNodes.update("ordered_list", { ...ordered, attrs: { order: { default: 1, validate: (v: unknown) => { if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 1e6) throw new RangeError("order"); } } } })
    // A checklist: items with a tick box (drawn by pages.ts).
    .addToEnd("check_list", {
      content: "check_item+", group: "block",
      parseDOM: [{ tag: "ul[data-check]" }],
      toDOM: () => ["ul", { "data-check": "" }, 0],
    })
    .addToEnd("check_item", {
      content: "paragraph block*", defining: true,
      attrs: { checked: { default: false, validate: (v: unknown) => { if (typeof v !== "boolean") throw new RangeError("checked"); } } },
      parseDOM: [{ tag: "li[data-checked]", getAttrs: (dom) => ({ checked: (dom as HTMLElement).getAttribute("data-checked") === "true" }) }],
      toDOM: (n) => ["li", { "data-checked": String(n.attrs.checked) }, 0],
    }),
  marks: base.spec.marks,
});

/** The most a page may hold, in characters, when read from a file (about 5,000 printed pages). */
export const MAX_PAGE_CHARS = 20_000_000;

/** A page's contents in a Book: the editor state, plus counters for "unsaved changes". */
export class PageModel implements PageContent {
  state: EditorState;
  version = 0;
  savedVersion = 0;
  constructor(doc?: PMNode) {
    this.state = EditorState.create({ schema, doc: doc ?? emptyPage() });
  }
  toJSON(): unknown { return this.state.doc.toJSON(); }
  get doc(): PMNode { return this.state.doc; }
}

export function emptyPage(): PMNode {
  return schema.node("doc", null, [schema.node("paragraph")]);
}

/**
 * Read a page from a file. Anything the schema doesn't know, or that breaks
 * its rules (a list item outside a list, an alignment of "javascript:"…),
 * throws; the caller says the file is damaged.
 */
export function pageFromJSON(json: unknown): PMNode {
  if (!json || typeof json !== "object") throw new Error("not a page");
  let chars = 0;
  // Count text first: a crafted file shouldn't get to build a gigantic document.
  const walk = (n: unknown, depth: number) => {
    if (depth > 200) throw new Error("too deep");
    if (!n || typeof n !== "object") return;
    const o = n as { text?: unknown; content?: unknown };
    if (typeof o.text === "string") { chars += o.text.length; if (chars > MAX_PAGE_CHARS) throw new Error("too big"); }
    if (Array.isArray(o.content)) for (const c of o.content) walk(c, depth + 1);
  };
  walk(json, 0);
  const doc = PMNode.fromJSON(schema, json);
  doc.check(); // content rules and attribute validation
  return doc;
}

const counted = new WeakMap<PMNode, PageCounts>();

/**
 * Words and characters, for the status bar and the tab's hover card.
 * Counted per block and remembered: an edit only changes the blocks it
 * touches (the rest are the same objects), so a long page recounts one
 * paragraph per keystroke, not the whole page.
 */
export interface PageCounts { words: number; chars: number; noSpaces: number; paras: number }

export function pageCounts(doc: PMNode): PageCounts {
  const hit = counted.get(doc);
  if (hit) return hit;
  const out: PageCounts = { words: 0, chars: 0, noSpaces: 0, paras: 0 };
  if (doc.isTextblock) {
    const text = doc.textBetween(0, doc.content.size, undefined, " "); // a line break separates words
    out.words = text.match(/[\p{L}\p{N}][\p{L}\p{N}'’\-]*/gu)?.length ?? 0;
    out.chars = text.length;
    out.noSpaces = text.replace(/\s/g, "").length;
    out.paras = out.noSpaces ? 1 : 0; // as in Pages, empty lines aren't paragraphs
  } else {
    doc.forEach((child) => { const c = pageCounts(child); out.words += c.words; out.chars += c.chars; out.noSpaces += c.noSpaces; out.paras += c.paras; });
  }
  counted.set(doc, out);
  return out;
}

export const alignOf = (attrs: Attrs): Align => align(attrs.align);
export const spacingOf = (attrs: Attrs): Spacing => spacing(attrs.spacing);

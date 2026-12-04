/**
 * Bento Pages: what a page can hold, and its contents in a Book.
 *
 * A page is a ProseMirror document. The schema is deliberately small:
 * paragraphs (with an alignment, line spacing, indent and space before and
 * after) and headings (with an alignment), quotes, bulleted, numbered and
 * check lists, tables, pictures, dividers, page breaks and line breaks;
 * bold, italic, underline, strikethrough, font, size, text colour and
 * highlight (named palette colours, so they suit every theme), and links.
 * Nothing in a page can reach out of it: links are only http(s) and mailto
 * (and open in the browser, never in Bento), pictures are held inline as
 * data URLs (never fetched), and there's no raw HTML. Everything read from a
 * file goes through the schema (`Node.fromJSON` refuses unknown kinds of
 * content) and attributes are checked against short whitelists.
 *
 * The document itself carries its named text styles (Body, Title, Heading
 * 1–3: font, size, weight, colour, spacing) and its page setup (paper,
 * orientation, margins, or pageless) and its header, footer and page numbers.
 *
 * This file has no editor UI (that's pages.ts), so the file format and the
 * tests can use it without a page on screen.
 */
import { Schema, Node as PMNode, type NodeSpec, type MarkSpec, type Attrs } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { addListNodes } from "prosemirror-schema-list";
import { tableNodes } from "prosemirror-tables";
import { safeImageUrl } from "./sanitize";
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
/** Indents, in steps of half an inch (36 pt), up to 4 inches. */
export const INDENT_STEP = 36;
export const MAX_INDENT = 8;
const validIndent = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_INDENT;
/** Space before or after, in points (half points allowed). */
export const validSpace = (v: unknown) => typeof v === "number" && v >= 0 && v <= 144 && Number.isInteger(v * 2);
const spaceAttr = { default: null, validate: (v: unknown) => { if (!(v === null || validSpace(v))) throw new RangeError("space"); } };
const spaceFromDOM = (dom: HTMLElement, k: string) => { const v = dom.getAttribute(`data-${k}`); const n = v === null ? NaN : Number(v); return validSpace(n) ? n : null; };
const paraStyle = (n: PMNode) => {
  const a = n.attrs;
  const css = [
    align(a.align) === "left" ? "" : `text-align: ${align(a.align)}`,
    spacing(a.spacing) === DEFAULT_SPACING ? "" : `line-height: ${spacing(a.spacing)}`,
    validIndent(a.indent) && a.indent ? `margin-left: calc(${a.indent * INDENT_STEP} * var(--pt, 1.3333px))` : "",
    validSpace(a.before) ? `margin-top: calc(${a.before} * var(--pt, 1.3333px))` : "",
    validSpace(a.after) ? `margin-bottom: calc(${a.after} * var(--pt, 1.3333px))` : "",
  ].filter(Boolean).join("; ");
  const out: Record<string, string> = css ? { style: css } : {};
  if (validIndent(a.indent) && a.indent) out["data-indent"] = String(a.indent);
  if (validSpace(a.before)) out["data-before"] = String(a.before);
  if (validSpace(a.after)) out["data-after"] = String(a.after);
  return out;
};

/* ------------------------------ links ------------------------------ */

/** A link a page may hold: web (http, https) or mail, nothing else (no javascript:, file: or app links). */
export function safeHref(v: unknown): string | null {
  if (typeof v !== "string" || !v || v.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(v)) return null;
  let u: URL;
  try { u = new URL(v); } catch { return null; }
  if (u.protocol === "mailto:") return /^mailto:[^@]+@[^@]+$/i.test(v) ? v : null;
  return (u.protocol === "http:" || u.protocol === "https:") && u.hostname ? v : null;
}
/** What someone typed as a link, made into one: "example.com" → https, "a@b.co" → mailto. */
export function hrefFromInput(text: string): string | null {
  const t = text.trim();
  if (!t) return null;
  if (/^[^\s@:/]+@[^\s@]+\.[^\s@]+$/.test(t)) return safeHref(`mailto:${t}`);
  if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return safeHref(t);
  return /^[^\s/]+\.[^\s/]+/.test(t) ? safeHref(`https://${t}`) : null;
}

/* ------------------------------ pictures ------------------------------ */

/** The most one picture may take in a file (a data URL, in characters: about 15 MB of picture). */
export const MAX_IMAGE_CHARS = 20_000_000;
const validImage = (v: unknown) => typeof v === "string" && v.length <= MAX_IMAGE_CHARS && !!safeImageUrl(v);
/** A picture's width, as a share of the text's width (null: its own size, up to the full width). */
const validWidth = (v: unknown) => v === null || (typeof v === "number" && v >= 0.05 && v <= 1);
const IMG_ALIGNS = new Set(["left", "center", "right"]);

/** The palette (as in sheets: format.ts HUES), by name. Colours themselves live in the stylesheet, per theme. */
export const PAGE_HUES = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"] as const;
const HUE_SET = new Set<string>(PAGE_HUES);

/* ------------------------------ fonts ------------------------------ */

/** Every font a page may name (Mac and Windows lists together, so a file
 *  from one opens on the other); "Segoe UI" stands for the system font. */
export const PAGE_FONTS = ["Segoe UI", "Arial", "Helvetica Neue", "Avenir Next", "Calibri", "Georgia", "Cambria", "Times New Roman", "Verdana", "Menlo", "Consolas", "Source Serif 4"] as const;
const FONT_SET = new Set<string>(PAGE_FONTS);
const SERIF = new Set(["Georgia", "Cambria", "Times New Roman", "Source Serif 4"]);
const MONO = new Set(["Menlo", "Consolas"]);
/** A font's CSS stack: the font, its nearest match on the other system, then the generic family. */
export function fontStack(f: string): string {
  if (!FONT_SET.has(f) || f === "Segoe UI") return 'var(--font-ui)';
  if (MONO.has(f)) return `"${f}", Menlo, Consolas, monospace`;
  if (SERIF.has(f)) return `"${f}", Georgia, serif`;
  return `"${f}", "Helvetica Neue", Arial, sans-serif`;
}
/** Sizes in points: a sane range, in half points. */
const validSize = (v: unknown) => typeof v === "number" && v >= 4 && v <= 400 && Number.isInteger(v * 2);

/* ------------------------------ styles ------------------------------ */

/** The named text styles: change one and every paragraph in that style follows. */
export const STYLE_NAMES = ["body", "title", "h1", "h2", "h3"] as const;
export type StyleName = (typeof STYLE_NAMES)[number];
export interface TextStyle {
  font: string;
  /** Points. */
  size: number;
  bold: boolean;
  italic: boolean;
  /** A palette colour, or null for the page's text colour. */
  color: string | null;
  /** Space above and below, in points. */
  before: number;
  after: number;
}
export type PageStyles = Record<StyleName, TextStyle>;
export const DEFAULT_STYLES: PageStyles = {
  body: { font: "Segoe UI", size: 11, bold: false, italic: false, color: null, before: 0, after: 0 },
  title: { font: "Segoe UI", size: 24, bold: true, italic: false, color: null, before: 0, after: 8 },
  h1: { font: "Segoe UI", size: 18, bold: true, italic: false, color: null, before: 16, after: 4 },
  h2: { font: "Segoe UI", size: 14, bold: true, italic: false, color: null, before: 12, after: 3 },
  h3: { font: "Segoe UI", size: 12, bold: true, italic: false, color: "gray", before: 10, after: 2 },
};
function checkStyles(v: unknown) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new RangeError("styles");
  const o = v as Record<string, unknown>;
  if (Object.keys(o).length !== STYLE_NAMES.length) throw new RangeError("styles");
  for (const n of STYLE_NAMES) {
    const st = o[n] as Record<string, unknown> | undefined;
    if (!st || typeof st !== "object" || Object.keys(st).length !== 7) throw new RangeError("style");
    if (!FONT_SET.has(st.font as string) || !validSize(st.size) || typeof st.bold !== "boolean" || typeof st.italic !== "boolean"
      || !(st.color === null || HUE_SET.has(st.color as string)) || !validSpace(st.before) || !validSpace(st.after)) throw new RangeError("style");
  }
}

/* ------------------------------ page setup ------------------------------ */

export interface PageSetup { size: "letter" | "a4"; landscape: boolean; margins: "narrow" | "normal" | "wide"; pageless: boolean }
export const DEFAULT_SETUP: PageSetup = { size: "letter", landscape: false, margins: "normal", pageless: false };
/** Paper in CSS pixels (96 to the inch: A4 exactly, so printed pages line up), and margins. */
export const PAPER = { letter: { w: 816, h: 1056 }, a4: { w: 793.7, h: 1122.52 } } as const;
export const MARGINS = { narrow: 48, normal: 96, wide: 144 } as const;
function checkSetup(v: unknown) {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Object.keys(o).length !== 4 || !(o.size === "letter" || o.size === "a4") || typeof o.landscape !== "boolean"
    || !(o.margins === "narrow" || o.margins === "normal" || o.margins === "wide") || typeof o.pageless !== "boolean") throw new RangeError("setup");
}
/** The page's paper and margins, landscape applied. */
export function paperOf(setup: PageSetup) {
  const p = PAPER[setup.size];
  return { w: setup.landscape ? p.h : p.w, h: setup.landscape ? p.w : p.h, m: MARGINS[setup.margins] };
}
/* --------------------------- header and footer --------------------------- */

/** A line of text at the top and foot of every page, and where the page number goes. */
export const NUMBERINGS = ["none", "header-right", "footer-center", "footer-right"] as const;
export interface HeaderFooter {
  header: string;
  footer: string;
  numbers: (typeof NUMBERINGS)[number];
  /** Leave the first page without them (a cover or title page). */
  skipFirst: boolean;
}
export const DEFAULT_HF: HeaderFooter = { header: "", footer: "", numbers: "none", skipFirst: false };
export const MAX_HF_CHARS = 300;
const validLine = (v: unknown) => typeof v === "string" && v.length <= MAX_HF_CHARS && !/[\n\r]/.test(v);
function checkHf(v: unknown) {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Object.keys(o).length !== 4 || !validLine(o.header) || !validLine(o.footer)
    || !(NUMBERINGS as readonly unknown[]).includes(o.numbers) || typeof o.skipFirst !== "boolean") throw new RangeError("header");
}
export const hfOf = (doc: PMNode): HeaderFooter => doc.attrs.hf as HeaderFooter;
export const stylesOf = (doc: PMNode): PageStyles => doc.attrs.styles as PageStyles;
export const setupOf = (doc: PMNode): PageSetup => doc.attrs.setup as PageSetup;

const nodes: Record<string, NodeSpec> = {
  // The document carries its text styles and page setup.
  doc: {
    content: "block+",
    attrs: {
      styles: { default: DEFAULT_STYLES, validate: checkStyles },
      setup: { default: DEFAULT_SETUP, validate: checkSetup },
      hf: { default: DEFAULT_HF, validate: checkHf },
    },
  },
  paragraph: {
    content: "inline*", group: "block",
    attrs: {
      align: { default: "left", validate: (v: unknown) => { if (!ALIGNS.has(v as string)) throw new RangeError("align"); } },
      spacing: { default: DEFAULT_SPACING, validate: (v: unknown) => { if (!(SPACINGS as readonly unknown[]).includes(v)) throw new RangeError("spacing"); } },
      indent: { default: 0, validate: (v: unknown) => { if (!validIndent(v)) throw new RangeError("indent"); } },
      before: spaceAttr,
      after: spaceAttr,
    },
    parseDOM: [{ tag: "p", getAttrs: (dom) => {
      const d = dom as HTMLElement, indent = Number(d.getAttribute("data-indent") ?? 0);
      return { align: alignFromDOM(d), spacing: spacingFromDOM(d), indent: validIndent(indent) ? indent : 0, before: spaceFromDOM(d, "before"), after: spaceFromDOM(d, "after") };
    } }],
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
  // Everything after it starts on a new page.
  page_break: {
    group: "block", atom: true, selectable: true,
    parseDOM: [{ tag: "div.page-break" }],
    toDOM: () => ["div", { class: "page-break" }, ["span", { class: "label" }, "Page break"]],
  },
  // A picture between paragraphs, held in the page itself.
  image: {
    group: "block", atom: true, draggable: true,
    attrs: {
      src: { validate: (v: unknown) => { if (!validImage(v)) throw new RangeError("image"); } },
      alt: { default: "", validate: (v: unknown) => { if (typeof v !== "string" || v.length > 1000) throw new RangeError("alt"); } },
      width: { default: null, validate: (v: unknown) => { if (!validWidth(v)) throw new RangeError("width"); } },
      align: { default: "center", validate: (v: unknown) => { if (!IMG_ALIGNS.has(v as string)) throw new RangeError("align"); } },
    },
    // Only pictures that are already in the page (data URLs): a pasted web
    // picture isn't fetched (that would tell its site the page was opened).
    parseDOM: [{ tag: "img[src]", getAttrs: (dom) => {
      const d = dom as HTMLElement, src = d.getAttribute("src");
      if (!validImage(src)) return false;
      const w = Number(d.getAttribute("data-width")), a = d.getAttribute("data-align") ?? "center";
      return { src, alt: (d.getAttribute("alt") ?? "").slice(0, 1000), width: d.hasAttribute("data-width") && validWidth(w) ? w : null, align: IMG_ALIGNS.has(a) ? a : "center" };
    } }],
    toDOM: (n) => ["img", {
      class: "page-img", src: n.attrs.src, alt: n.attrs.alt, "data-align": n.attrs.align,
      ...(n.attrs.width === null ? {} : { "data-width": String(n.attrs.width), style: `width: ${n.attrs.width * 100}%` }),
    }],
  },
  text: { group: "inline" },
  hard_break: {
    inline: true, group: "inline", selectable: false,
    parseDOM: [{ tag: "br" }],
    toDOM: () => ["br"],
  },
};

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
  // A font or size picked for some text (over its style's). Kept when pasting
  // only from Bento itself, so pasted pages don't bring their fonts along.
  font: {
    attrs: { f: { validate: (v: unknown) => { if (!FONT_SET.has(v as string)) throw new RangeError("font"); } } },
    parseDOM: [{ tag: "span[data-font]", getAttrs: (dom) => { const f = (dom as HTMLElement).getAttribute("data-font"); return f && FONT_SET.has(f) ? { f } : false; } }],
    toDOM: (m) => ["span", { "data-font": m.attrs.f, style: `font-family: ${fontStack(m.attrs.f)}` }, 0],
  },
  size: {
    attrs: { pt: { validate: (v: unknown) => { if (!validSize(v)) throw new RangeError("size"); } } },
    parseDOM: [{ tag: "span[data-size]", getAttrs: (dom) => { const pt = Number((dom as HTMLElement).getAttribute("data-size")); return validSize(pt) ? { pt } : false; } }],
    toDOM: (m) => ["span", { "data-size": String(m.attrs.pt), style: `font-size: calc(${m.attrs.pt} * var(--pt))` }, 0],
  },
  // A web or mail link. Not inclusive: typing at its end carries on as plain text.
  link: {
    attrs: { href: { validate: (v: unknown) => { if (!safeHref(v)) throw new RangeError("href"); } } },
    inclusive: false,
    parseDOM: [{ tag: "a[href]", getAttrs: (dom) => { const href = safeHref((dom as HTMLElement).getAttribute("href")); return href ? { href } : false; } }],
    toDOM: (m) => ["a", { href: m.attrs.href, rel: "noopener noreferrer nofollow", title: m.attrs.href }, 0],
  },
  highlight: {
    attrs: { c: hueAttr },
    parseDOM: [{ tag: "mark[data-hl]", getAttrs: (dom) => hueFrom((dom as HTMLElement).getAttribute("data-hl")) }],
    toDOM: (m) => ["mark", { "data-hl": m.attrs.c }, 0],
  },
};

/* ------------------------------ tables ------------------------------ */

const span = { default: 1, validate: (v: unknown) => { if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 1000) throw new RangeError("span"); } };
/** Column widths, in CSS pixels at 100%, one per column the cell spans (or none). */
const colwidth = { default: null, validate: (v: unknown) => {
  if (v !== null && !(Array.isArray(v) && v.length <= 1000 && v.every((w) => Number.isInteger(w) && w >= 0 && w <= 5000))) throw new RangeError("colwidth");
} };
const tableSpecs = tableNodes({
  tableGroup: "block",
  // Cells hold text, lists, quotes and pictures (not tables or page breaks).
  cellContent: "(paragraph | heading | bullet_list | ordered_list | check_list | blockquote | image | horizontal_rule)+",
  cellAttributes: {},
});
for (const k of ["table_cell", "table_header"] as const) tableSpecs[k] = { ...tableSpecs[k], attrs: { colspan: span, rowspan: span, colwidth } };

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
    })
    .append(tableSpecs),
  marks: base.spec.marks,
});

/** The most a page may hold, in characters, when read from a file (about 5,000 printed pages). */
export const MAX_PAGE_CHARS = 20_000_000;
/** And in pictures (data URL characters, all together). */
export const MAX_PAGE_IMAGES = 300_000_000;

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

/** A new, empty page: A4 paper, unless the system is set up for US Letter (US, Canada, Mexico, the Philippines…). */
export function emptyPage(locale = typeof navigator === "undefined" ? "en-US" : navigator.language): PMNode {
  const letter = /-(US|CA|MX|PH|CL|CO|VE|PR|GT|CR|PA|SV|DO|NI)$/i.test(locale);
  return schema.node("doc", { styles: DEFAULT_STYLES, setup: { ...DEFAULT_SETUP, size: letter ? "letter" : "a4" }, hf: DEFAULT_HF }, [schema.node("paragraph")]);
}

/**
 * Read a page from a file. Anything the schema doesn't know, or that breaks
 * its rules (a list item outside a list, an alignment of "javascript:"…),
 * throws; the caller says the file is damaged.
 */
export function pageFromJSON(json: unknown): PMNode {
  if (!json || typeof json !== "object") throw new Error("not a page");
  let chars = 0, pics = 0;
  // Count text first: a crafted file shouldn't get to build a gigantic document.
  const walk = (n: unknown, depth: number) => {
    if (depth > 200) throw new Error("too deep");
    if (!n || typeof n !== "object") return;
    const o = n as { text?: unknown; content?: unknown; attrs?: { src?: unknown } };
    if (typeof o.text === "string") { chars += o.text.length; if (chars > MAX_PAGE_CHARS) throw new Error("too big"); }
    if (typeof o.attrs?.src === "string") { pics += o.attrs.src.length; if (pics > MAX_PAGE_IMAGES) throw new Error("too big"); }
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

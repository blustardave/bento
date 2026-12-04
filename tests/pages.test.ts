/* Bento Pages: the page file format, unsaved-change tracking, and crafted files. */
import { Doc, Book } from "../src/doc";
import { encodeBento, decodeBento, gunzip } from "../src/bento";
import { DEFAULT_HF, DEFAULT_SETUP, DEFAULT_STYLES, PageModel, emptyPage, hrefFromInput, pageFromJSON, pageCounts, safeHref, schema } from "../src/pagemodel";
import { findAll } from "../src/pagefind";
import { eq, ok, done } from "./assert";

async function gz(obj: unknown): Promise<Uint8Array> {
  const stream = new Blob([typeof obj === "string" ? obj : JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function emptyBook() {
  const book = new Book("t.bento", "/t.bento");
  book.sheets.push(new Doc("t.bento", "/t.bento", book));
  return book;
}
const makeSheet = (book: Book) => (name: string) => { const d = new Doc(name, null, book); d.sheetName = name; return d; };

async function rejects(p: Promise<unknown>): Promise<string | null> {
  try { await p; return null; } catch (e) { return e instanceof Error ? e.message : String(e); }
}

const page = (content: unknown[]) => ({ format: "bento", version: 3, kind: "page", page: { doc: { type: "doc", content } } });
const para = (text: string, attrs?: object) => ({ type: "paragraph", ...(attrs ? { attrs } : {}), content: [{ type: "text", text }] });

(async () => {
  // ---- round trip ----
  {
    const N = schema.nodes, M = schema.marks;
    const doc = N.doc.create(null, [
      N.heading.create({ level: 0 }, schema.text("Title")),
      N.paragraph.create({ align: "center", spacing: "1.15" }, [schema.text("Hello "), schema.text("bold", [M.strong.create()]), schema.text(" world")]),
      N.bullet_list.create(null, [N.list_item.create(null, N.paragraph.create(null, schema.text("one")))]),
      N.ordered_list.create({ order: 3 }, [N.list_item.create(null, N.paragraph.create(null, schema.text("three")))]),
      N.blockquote.create(null, N.paragraph.create(null, schema.text("quoted"))),
      N.horizontal_rule.create(),
    ]);
    const book = emptyBook();
    book.kind = "page";
    book.page = new PageModel(doc);
    const bytes = await encodeBento(book);
    const raw = JSON.parse(await gunzip(bytes));
    eq([raw.version, raw.kind], [5, "page"], "pages are written as version 5, kind page");
    const back = emptyBook();
    await decodeBento(bytes, back, makeSheet(back));
    eq(back.kind, "page", "comes back as a page");
    ok((back.page as PageModel).doc.eq(doc), "every block, mark, alignment and list number comes back");
    eq(back.sheets.length, 1, "a page keeps its one placeholder sheet");
  }

  // ---- sheets are still version 2 (older Bentos keep opening them) ----
  {
    const raw = JSON.parse(await gunzip(await encodeBento(emptyBook())));
    eq([raw.version, raw.kind], [2, undefined], "sheet files are unchanged");
  }

  // ---- unsaved changes ----
  {
    const book = emptyBook();
    book.kind = "page";
    const model = new PageModel();
    book.page = model;
    eq(book.dirty, false, "a new page starts clean");
    const before = book.token;
    model.state = model.state.apply(model.state.tr.insertText("hi", 1));
    model.version++;
    eq(book.dirty, true, "an edit makes it unsaved");
    ok(book.token !== before, "and AutoSave sees the change");
    book.markSaved();
    eq(book.dirty, false, "saving clears it");
    const saved = await book.saveWith(async () => { model.version++; });
    eq([saved, book.dirty], [false, true], "an edit during a save stays unsaved");
  }

  // ---- counts ----
  {
    const d = pageFromJSON({ type: "doc", content: [para("Hello there, world."), para("It's a test")] });
    eq(pageCounts(d), { words: 6, chars: 30, noSpaces: 26, paras: 2 }, "words, characters and paragraphs");
    eq(pageCounts(pageFromJSON({ type: "doc", content: [para("one"), { type: "paragraph" }, para("two")] })).paras, 2, "empty lines aren't paragraphs");
  }

  // ---- crafted and damaged files are refused, not half-opened ----
  {
    const tryOpen = async (file: unknown) => { const b = emptyBook(); return rejects(decodeBento(await gz(file), b, makeSheet(b))); };
    ok(await tryOpen(page([{ type: "script", content: [] }])), "unknown kinds of content are refused");
    ok(await tryOpen(page([{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }] }])), "unknown marks (links) are refused");
    ok(await tryOpen(page([para("x", { align: "left;background:url(http://x)" })])), "alignment must be one of four words");
    eq({ ...pageFromJSON({ type: "doc", content: [para("x", { onclick: "alert(1)" })] }).firstChild!.attrs }, { align: "left", spacing: "1.5", indent: 0, before: null, after: null }, "unknown attributes are dropped");
    ok(await tryOpen(page([{ type: "heading", attrs: { level: 9 }, content: [] }])), "heading levels are 0–3");
    ok(await tryOpen(page([{ type: "ordered_list", attrs: { order: "1\" onmouseover=\"x" }, content: [{ type: "list_item", content: [para("x")] }] }])), "list numbers must be numbers");
    ok(await tryOpen(page([{ type: "list_item", content: [para("x")] }])), "content in the wrong place is refused");
    ok(await tryOpen(page([])), "an empty document is refused (it must hold a block)");
    ok(await tryOpen({ format: "bento", version: 3, kind: "page" }), "a page with no contents is refused");
    // Written out as text: JSON.stringify itself overflows on nesting this deep on Windows.
    const deep = '{"type":"blockquote","content":['.repeat(5000) + JSON.stringify(para("x")) + "]}".repeat(5000);
    ok(await tryOpen(`{"format":"bento","version":3,"kind":"page","page":{"doc":{"type":"doc","content":[${deep}]}}}`), "absurd nesting is refused without blowing the stack");
    ok(await tryOpen(page([para("x".repeat(21_000_000))])), "absurdly long text is refused");
    const newer = await tryOpen({ format: "bento", version: 6, kind: "page" });
    ok(newer && /newer version/.test(newer), "a file from a newer Bento says to update");
    eq(await tryOpen(page([para("fine", { align: "justify" })])), null, "a normal page opens");
    eq(await tryOpen(page([para("fine", { spacing: "2" })])), null, "a picked line spacing opens");
    eq(await tryOpen({ format: "bento", version: 3, kind: "page", page: { doc: { type: "doc", content: [para("old")] } } }), null, "a version 3 page still opens");
    ok(await tryOpen(page([para("x", { spacing: "3;color:red" })])), "line spacing must be one of the steps");
    eq(pageFromJSON({ type: "doc", content: [para("x")] }).firstChild!.attrs.spacing, "1.5", "a page from before line spacing reads as 1.5");
  }

  // ---- checklists, text colour and highlight ----
  {
    const tryOpen = async (file: unknown) => { const b = emptyBook(); return rejects(decodeBento(await gz(file), b, makeSheet(b))); };
    const item = (text: string, checked: unknown) => ({ type: "check_item", attrs: { checked }, content: [para(text)] });
    const marked = (mark: object) => [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [mark] }] }];
    eq(await tryOpen(page([{ type: "check_list", content: [item("done", true), item("todo", false)] }])), null, "a checklist opens");
    ok(await tryOpen(page([{ type: "check_list", content: [item("x", "yes")] }])), "a tick that isn't true/false is refused");
    eq(await tryOpen(page(marked({ type: "color", attrs: { c: "orange" } }))), null, "a palette text colour opens");
    eq(await tryOpen(page(marked({ type: "highlight", attrs: { c: "yellow" } }))), null, "a palette highlight opens");
    ok(await tryOpen(page(marked({ type: "color", attrs: { c: "red;background:url(x)" } }))), "a text colour outside the palette is refused");
    ok(await tryOpen(page(marked({ type: "highlight", attrs: { c: "#ff0000" } }))), "a highlight outside the palette is refused");

    // Round trip keeps the ticks and colours.
    const N = schema.nodes, M = schema.marks;
    const doc = N.doc.create(null, [
      N.check_list.create(null, [
        N.check_item.create({ checked: true }, N.paragraph.create(null, schema.text("done"))),
        N.check_item.create({ checked: false }, N.paragraph.create(null, schema.text("todo", [M.color.create({ c: "blue" }), M.highlight.create({ c: "green" })]))),
      ]),
    ]);
    const book = emptyBook(); book.kind = "page"; book.page = new PageModel(doc);
    const back = emptyBook();
    await decodeBento(await encodeBento(book), back, makeSheet(back));
    ok((back.page as PageModel).doc.eq(doc), "checklists and colours survive a save");
  }

  // ---- styles, page setup, fonts and sizes ----
  {
    const tryOpen = async (file: unknown) => { const b = emptyBook(); return rejects(decodeBento(await gz(file), b, makeSheet(b))); };
    const withAttrs = (attrs: object) => ({ format: "bento", version: 4, kind: "page", page: { doc: { type: "doc", attrs, content: [para("x")] } } });
    const styles = (change: object) => ({ ...DEFAULT_STYLES, body: { ...DEFAULT_STYLES.body, ...change } });
    eq(await tryOpen(withAttrs({ styles: DEFAULT_STYLES, setup: DEFAULT_SETUP })), null, "styles and setup open");
    eq(pageFromJSON({ type: "doc", content: [para("x")] }).attrs.setup, DEFAULT_SETUP, "an older page gets the default setup");
    ok(await tryOpen(withAttrs({ styles: styles({ font: "Comic Sans\"; x" }) })), "a style's font must be one Bento knows");
    ok(await tryOpen(withAttrs({ styles: styles({ size: 1e9 }) })), "a style's size must be sane");
    ok(await tryOpen(withAttrs({ styles: styles({ color: "#f00" }) })), "a style's colour must be from the palette");
    ok(await tryOpen(withAttrs({ styles: styles({ extra: 1 }) })), "a style can't carry anything else");
    ok(await tryOpen(withAttrs({ styles: { ...DEFAULT_STYLES, h9: DEFAULT_STYLES.h1 } })), "no made-up styles");
    ok(await tryOpen(withAttrs({ setup: { ...DEFAULT_SETUP, size: "tabloid" } })), "paper must be Letter or A4");
    ok(await tryOpen(withAttrs({ setup: { ...DEFAULT_SETUP, margins: "1in;x" } })), "margins must be a preset");
    const marked = (mark: object) => page([{ type: "paragraph", content: [{ type: "text", text: "x", marks: [mark] }] }]);
    eq(await tryOpen(marked({ type: "font", attrs: { f: "Georgia" } })), null, "a known font opens");
    ok(await tryOpen(marked({ type: "font", attrs: { f: "x\"; background:url(y)" } })), "an unknown font is refused");
    eq(await tryOpen(marked({ type: "size", attrs: { pt: 14.5 } })), null, "a size in half points opens");
    ok(await tryOpen(marked({ type: "size", attrs: { pt: "14px;color:red" } })), "a size must be a number");
    ok(await tryOpen(marked({ type: "size", attrs: { pt: 9999 } })), "an absurd size is refused");
    eq(emptyPage("en-US").attrs.setup.size, "letter", "a new page is Letter in the US");
    eq(emptyPage("en-GB").attrs.setup.size, "a4", "and A4 elsewhere");
    // Round trip.
    const N = schema.nodes, M = schema.marks;
    const doc = N.doc.create({ styles: styles({ font: "Georgia", size: 12 }), setup: { ...DEFAULT_SETUP, size: "a4", landscape: true, pageless: true } },
      N.paragraph.create(null, schema.text("big", [M.font.create({ f: "Menlo" }), M.size.create({ pt: 20 })])));
    const book = emptyBook(); book.kind = "page"; book.page = new PageModel(doc);
    const back = emptyBook();
    await decodeBento(await encodeBento(book), back, makeSheet(back));
    ok((back.page as PageModel).doc.eq(doc), "styles, setup, fonts and sizes survive a save");
  }

  // ---- indents, spacing, page breaks, links, pictures, tables, header and footer ----
  {
    const tryOpen = async (file: unknown) => { const b = emptyBook(); return rejects(decodeBento(await gz(file), b, makeSheet(b))); };
    const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const img = (attrs: object) => ({ type: "image", attrs: { src: PNG, ...attrs } });
    const linked = (href: unknown) => page([{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href } }] }] }]);
    const cell = (text: string, attrs?: object) => ({ type: "table_cell", ...(attrs ? { attrs } : {}), content: [para(text)] });
    const table = (rows: unknown[][]) => ({ type: "table", content: rows.map((r) => ({ type: "table_row", content: r })) });

    eq(await tryOpen(page([para("x", { indent: 2, before: 6, after: 12.5 })])), null, "indent and space before/after open");
    ok(await tryOpen(page([para("x", { indent: 99 })])), "an absurd indent is refused");
    ok(await tryOpen(page([para("x", { indent: "1;color:red" })])), "an indent must be a whole number");
    ok(await tryOpen(page([para("x", { before: "6pt" })])), "space before must be a number");
    eq(await tryOpen(page([para("a"), { type: "page_break" }, para("b")])), null, "a page break opens");

    eq(await tryOpen(linked("https://example.com/a?b=c#d")), null, "a web link opens");
    eq(await tryOpen(linked("mailto:someone@example.com")), null, "a mail link opens");
    ok(await tryOpen(linked("javascript:alert(1)")), "a script link is refused");
    ok(await tryOpen(linked("file:///etc/passwd")), "a file link is refused");
    ok(await tryOpen(linked("https://example.com/\" onmouseover=\"x")), "a link with spaces or quotes-in-attributes tricks is refused");
    ok(await tryOpen(linked("data:text/html,<script>")), "a data link is refused");
    eq(safeHref("http://localhost:1420/x"), "http://localhost:1420/x", "http is fine");
    eq(safeHref("https://"), null, "a link needs a host");
    eq(hrefFromInput("example.com/page"), "https://example.com/page", "a bare address becomes https");
    eq(hrefFromInput("me@example.com"), "mailto:me@example.com", "an email address becomes mailto");
    eq(hrefFromInput("javascript:alert(1)"), null, "typing a script link gives nothing");
    eq(hrefFromInput("hello"), null, "a plain word isn't a link");

    eq(await tryOpen(page([img({ width: 0.5, align: "left", alt: "A cat" })])), null, "a picture opens");
    eq(await tryOpen(page([img({})])), null, "a picture at its own size opens");
    ok(await tryOpen(page([img({ src: "https://tracker.example/pixel.png" })])), "a remote picture is refused (it would phone home)");
    ok(await tryOpen(page([img({ src: "data:text/html;base64,PHNjcmlwdD4=" })])), "a data URL that isn't a picture is refused");
    ok(await tryOpen(page([img({ width: 3 })])), "a picture wider than the page is refused");
    ok(await tryOpen(page([img({ align: "javascript" })])), "a picture's alignment is checked");
    ok(await tryOpen(page([img({ src: "data:image/png;base64," + "A".repeat(21_000_000) })])), "an absurdly large picture is refused");

    eq(await tryOpen(page([table([[cell("a"), cell("b")], [cell("c", { colspan: 1, rowspan: 1, colwidth: [120] }), cell("d")]])])), null, "a table opens");
    ok(await tryOpen(page([table([[cell("a", { colspan: "2\" x" })]])])), "a cell's span must be a whole number");
    ok(await tryOpen(page([table([[cell("a", { colspan: 1e9 })]])])), "an absurd span is refused");
    ok(await tryOpen(page([table([[cell("a", { colwidth: ["100px"] })]])])), "column widths must be numbers");
    ok(await tryOpen(page([table([[{ type: "table_cell", content: [{ type: "page_break" }] }]])])), "a page break can't go in a cell");
    ok(await tryOpen(page([{ type: "table_row", content: [cell("a")] }])), "a row outside a table is refused");

    const withHf = (hf: object) => ({ format: "bento", version: 5, kind: "page", page: { doc: { type: "doc", attrs: { hf }, content: [para("x")] } } });
    eq(await tryOpen(withHf({ header: "Report", footer: "Draft", numbers: "footer-right", skipFirst: true })), null, "a header and footer open");
    ok(await tryOpen(withHf({ ...DEFAULT_HF, numbers: "everywhere" })), "page numbers go in one of a few places");
    ok(await tryOpen(withHf({ ...DEFAULT_HF, header: "x".repeat(1000) })), "an absurd header is refused");
    ok(await tryOpen(withHf({ ...DEFAULT_HF, extra: 1 })), "a header can't carry anything else");
    eq(pageFromJSON({ type: "doc", content: [para("x")] }).attrs.hf, DEFAULT_HF, "an older page has no header or footer");

    // Round trip.
    const doc = pageFromJSON({ type: "doc", attrs: { hf: { header: "H", footer: "F", numbers: "header-right", skipFirst: false } }, content: [
      para("indented", { indent: 1, before: 4, after: 8 }),
      { type: "paragraph", content: [{ type: "text", text: "link", marks: [{ type: "link", attrs: { href: "https://example.com" } }] }] },
      { type: "page_break" },
      img({ width: 0.25, align: "right", alt: "dot" }),
      table([[cell("a"), cell("b", { colspan: 1, rowspan: 1, colwidth: [200] })]]),
    ] });
    const book = emptyBook(); book.kind = "page"; book.page = new PageModel(doc);
    const back = emptyBook();
    await decodeBento(await encodeBento(book), back, makeSheet(back));
    ok((back.page as PageModel).doc.eq(doc), "indents, links, breaks, pictures, tables and the header survive a save");
    eq(pageCounts(doc).words, 4, "words in tables count");
  }

  // ---- find ----
  {
    const N = schema.nodes, M = schema.marks;
    const doc = N.doc.create(null, [
      N.paragraph.create(null, [schema.text("The cat and "), schema.text("the", [M.strong.create()]), schema.text(" theme.")]),
      N.paragraph.create(null, [schema.text("ab"), N.hard_break.create(), schema.text("cd")]),
    ]);
    const texts = (q: string, cs = false, whole = false) => findAll(doc, q, cs, whole).hits.map((h) => doc.textBetween(h.from, h.to));
    eq(texts("the"), ["The", "the", "the"], "finds ignoring case, across bold");
    eq(texts("the", true), ["the", "the"], "match case");
    eq(texts("the", false, true), ["The", "the"], "whole word skips 'theme'");
    eq(texts("cat and the"), ["cat and the"], "a match can cross a bold boundary");
    eq(texts("bc"), [], "a line break is never part of a match");
    eq(findAll(doc, "", false, false).hits, [], "an empty search finds nothing");
    const big = N.doc.create(null, N.paragraph.create(null, schema.text("a".repeat(20_000))));
    const r = findAll(big, "a", false, false);
    eq([r.hits.length, r.capped], [10_000, true], "matches are capped");
  }

  done("PAGES");
})();

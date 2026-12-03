/* Bento Pages: the page file format, unsaved-change tracking, and crafted files. */
import { Doc, Book } from "../src/doc";
import { encodeBento, decodeBento, gunzip } from "../src/bento";
import { PageModel, pageFromJSON, pageCounts, schema } from "../src/pagemodel";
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
      N.paragraph.create({ align: "center" }, [schema.text("Hello "), schema.text("bold", [M.strong.create()]), schema.text(" world")]),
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
    eq([raw.version, raw.kind], [3, "page"], "pages are written as version 3, kind page");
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
    eq(pageCounts(d), { words: 6, chars: 30 }, "words and characters");
  }

  // ---- crafted and damaged files are refused, not half-opened ----
  {
    const tryOpen = async (file: unknown) => { const b = emptyBook(); return rejects(decodeBento(await gz(file), b, makeSheet(b))); };
    ok(await tryOpen(page([{ type: "script", content: [] }])), "unknown kinds of content are refused");
    ok(await tryOpen(page([{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }] }])), "unknown marks (links) are refused");
    ok(await tryOpen(page([para("x", { align: "left;background:url(http://x)" })])), "alignment must be one of four words");
    eq({ ...pageFromJSON({ type: "doc", content: [para("x", { onclick: "alert(1)" })] }).firstChild!.attrs }, { align: "left" }, "unknown attributes are dropped");
    ok(await tryOpen(page([{ type: "heading", attrs: { level: 9 }, content: [] }])), "heading levels are 0–3");
    ok(await tryOpen(page([{ type: "ordered_list", attrs: { order: "1\" onmouseover=\"x" }, content: [{ type: "list_item", content: [para("x")] }] }])), "list numbers must be numbers");
    ok(await tryOpen(page([{ type: "list_item", content: [para("x")] }])), "content in the wrong place is refused");
    ok(await tryOpen(page([])), "an empty document is refused (it must hold a block)");
    ok(await tryOpen({ format: "bento", version: 3, kind: "page" }), "a page with no contents is refused");
    // Written out as text: JSON.stringify itself overflows on nesting this deep on Windows.
    const deep = '{"type":"blockquote","content":['.repeat(5000) + JSON.stringify(para("x")) + "]}".repeat(5000);
    ok(await tryOpen(`{"format":"bento","version":3,"kind":"page","page":{"doc":{"type":"doc","content":[${deep}]}}}`), "absurd nesting is refused without blowing the stack");
    ok(await tryOpen(page([para("x".repeat(21_000_000))])), "absurdly long text is refused");
    const newer = await tryOpen({ format: "bento", version: 4, kind: "page" });
    ok(newer && /newer version/.test(newer), "a file from a newer Bento says to update");
    eq(await tryOpen(page([para("fine", { align: "justify" })])), null, "a normal page opens");
  }

  done("PAGES");
})();

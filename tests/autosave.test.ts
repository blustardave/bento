/* AutoSave, recovery copies, and saving while edits happen (AUDIT.md T2, D3).
 * The App's own save paths (Ctrl+S, close, quit) aren't covered yet: they live
 * inside the App class and need pulling out first (AUDIT.md F1). */
// @fake-native
import "./dom";
import { AutoSaver } from "../src/autosave";
import { Doc, Book } from "../src/doc";
import { encodeBento, decodeBento } from "../src/bento";
import { files, log } from "./fakes/native";
import { eq, ok, done } from "./assert";

let now = 1_000_000;
Date.now = () => now;

function mk(path: string | null, rows: string[][] = [["a"]]) {
  const b = new Book("x", path);
  const d = new Doc("x", path, b);
  b.sheets.push(d);
  d.load(rows);
  d.loading = null;
  return { b, d };
}

(async () => {
  const bento = mk("/f.bento"), csv = mk("/f.csv"), untitled = mk(null);
  let inPlace = 0, failInPlace = false;
  const saver = new AutoSaver(() => [bento.b, csv.b, untitled.b], encodeBento, async (b) => {
    if (failInPlace) return false;
    inPlace++;
    b.markSaved();
    return true;
  });
  const tick = () => (saver as unknown as { tick(): Promise<void> }).tick();
  await saver.leftovers(); // sets up the recovery folder
  await tick();
  ok(!log.length, "nothing written while every file is clean");

  bento.d.setCells([{ r: 0, c: 0, v: "b" }]);
  csv.d.setCells([{ r: 0, c: 0, v: "b" }]);
  untitled.d.setCells([{ r: 0, c: 0, v: "b" }]);
  now += 500; await tick();
  ok(inPlace === 0 && !log.length, "nothing saved within the quiet period");

  now += 2000; await tick();
  eq(inPlace, 1, ".bento saved in place after 2 s without changes");
  ok(!bento.b.dirty, "the .bento is clean after AutoSave");
  ok(files.has(`/rec/${csv.b.id}.bento`) && files.has(`/rec/${csv.b.id}.json`), "a CSV gets a recovery copy");
  ok(!log.some((l) => l.includes("/f.csv")), "a CSV is never written by AutoSave");
  ok(files.has(`/rec/${untitled.b.id}.bento`), "an untitled sheet gets a recovery copy");

  /* The recovery copy holds the latest contents. */
  {
    const back = mk(null);
    await decodeBento(files.get(`/rec/${csv.b.id}.bento`)!, back.b, (n) => new Doc(n, null, back.b));
    eq(back.d.raw(0, 0), "b", "the recovery copy has the unsaved edit");
  }

  /* A long burst of edits still saves within 30 s. */
  const n0 = inPlace;
  for (let i = 0; i < 62; i++) { bento.d.setCells([{ r: 0, c: 0, v: "v" + i }]); now += 500; await tick(); }
  ok(inPlace > n0, "saved during a 31 s burst of edits");

  /* Undone back to the saved state: the recovery copy goes. */
  while (csv.d.dirty) csv.d.undo();
  now += 100; await tick();
  ok(!files.has(`/rec/${csv.b.id}.bento`), "recovery copy removed when undone back to saved");

  /* In-place save failed: fall back to a recovery copy. */
  failInPlace = true;
  bento.d.setCells([{ r: 0, c: 0, v: "zz" }]);
  await tick(); now += 2500; await tick();
  ok(files.has(`/rec/${bento.b.id}.bento`), "a failed AutoSave falls back to a recovery copy");

  /* Leftovers are what a relaunch offers back. */
  const left = await saver.leftovers();
  eq(left.map((l) => l.id).sort(), [bento.b.id, untitled.b.id].sort(), "leftovers lists the unsaved files");
  eq(left.find((l) => l.id === bento.b.id)?.path, "/f.bento", "leftovers keep the original path");

  /* Saved or closed on purpose: the copy goes. */
  await saver.discard(untitled.b.id);
  ok(!files.has(`/rec/${untitled.b.id}.bento`) && !files.has(`/rec/${untitled.b.id}.json`), "discard removes both recovery files");

  /* A half-written copy (no .bento next to the .json) is skipped, not an error. */
  files.set("/rec/broken.json", new TextEncoder().encode(JSON.stringify({ id: "broken", name: "b", path: null, savedAt: 1 })));
  ok(!(await saver.leftovers()).some((l) => l.id === "broken"), "a half-written recovery copy is skipped");
  files.delete("/rec/broken.json");

  /* AutoSave turned off: a .bento gets a recovery copy instead. */
  failInPlace = false;
  localStorage.setItem("bento.autosave", "off");
  const off = mk("/g.bento");
  const saver2 = new AutoSaver(() => [off.b], encodeBento, async (b) => { inPlace++; b.markSaved(); return true; });
  const tick2 = () => (saver2 as unknown as { tick(): Promise<void> }).tick();
  await saver2.leftovers();
  await tick2();
  const before = inPlace;
  off.d.setCells([{ r: 0, c: 0, v: "q" }]);
  await tick2(); now += 2500; await tick2();
  ok(inPlace === before && files.has(`/rec/${off.b.id}.bento`), "with AutoSave off, a .bento gets a recovery copy, not a save");
  localStorage.removeItem("bento.autosave");

  /* Huge files are saved at most every 30 s. */
  const big = mk("/big.bento", Array.from({ length: 200_001 }, (_, i) => [String(i)]));
  const saver3 = new AutoSaver(() => [big.b], encodeBento, async (b) => { inPlace++; b.markSaved(); return true; });
  const tick3 = () => (saver3 as unknown as { tick(): Promise<void> }).tick();
  await saver3.leftovers();
  await tick3();
  const b0 = inPlace;
  big.d.setCells([{ r: 0, c: 0, v: "x" }]);
  await tick3(); now += 2500; await tick3();
  eq(inPlace, b0, "a file over 200,000 rows isn't saved after a short pause");
  now += 30_000; await tick3();
  eq(inPlace, b0 + 1, "a file over 200,000 rows is saved once 30 s have passed");

  /* An edit made while a save is being written stays unsaved (D3). */
  {
    const f = mk("/s.bento");
    f.d.setCells([{ r: 0, c: 0, v: "first" }]);
    let release!: () => void;
    let writing!: () => void;
    const inWrite = new Promise<void>((res) => { writing = res; });
    const saving = f.b.saveWith(async () => {
      const bytes = await encodeBento(f.b);
      await new Promise<void>((res) => { release = res; writing(); });
      files.set("/s.bento", bytes);
    });
    await inWrite;
    f.d.setCells([{ r: 0, c: 0, v: "typed during the save" }]);
    release();
    eq(await saving, false, "saveWith reports that the book changed during the write");
    ok(f.b.dirty, "the book is still unsaved after an edit during the save");
    eq(await f.b.saveWith(async () => { files.set("/s.bento", await encodeBento(f.b)); }), true, "a save with no edits during it marks the book saved");
    ok(!f.b.dirty, "and the book is clean");
  }

  done("AUTOSAVE");
})();

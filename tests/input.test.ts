/* Keyboard and wheel handling. */
import "./dom";
import { WheelZoom, SCROLL_TAIL_MS } from "../src/wheelzoom";
import { isAltGr, cmdKey, isMac } from "../src/platform";
import { sameClipText, rangesGrid } from "../src/grid";
import { modal } from "../src/ui";
import { eq, done } from "./assert";

const ev = (o: Partial<{ ctrlKey: boolean; metaKey: boolean; deltaY: number; deltaMode: number }>) => ({ ctrlKey: false, metaKey: false, deltaY: 0, deltaMode: 0, ...o });

/* The copy-zooms-the-app bug: scrolling, then pressing Ctrl to copy during the scroll's tail. */
for (const mac of [false, true]) {
  const z = new WheelZoom(mac);
  let t = 0;
  for (let i = 0; i < 20; i++) z.handle(ev({ deltaY: -30 }), (t += 16)); // a trackpad scroll
  const tail = [];
  for (let i = 0; i < 20; i++) tail.push(z.handle(ev({ deltaY: -10, ctrlKey: true, metaKey: mac }), (t += 16)).kind);
  eq([...new Set(tail)], ["scroll"], `${mac ? "Mac" : "Windows"}: scroll tail with Ctrl/⌘ held never zooms`);
}
{
  const z = new WheelZoom(false);
  z.handle(ev({ deltaY: 100 }), 0);
  eq(z.handle(ev({ ctrlKey: true, deltaY: -100 }), SCROLL_TAIL_MS + 10), { kind: "step", dir: 1 }, "Ctrl + wheel after a pause zooms in one step");
  eq(z.handle(ev({ ctrlKey: true, deltaY: 100 }), SCROLL_TAIL_MS + 50), { kind: "step", dir: -1 }, "…and out");
  eq(z.handle(ev({ ctrlKey: true, deltaY: 0 }), SCROLL_TAIL_MS + 90).kind, "ignore", "sideways Ctrl+scroll doesn't zoom out");
  eq(z.handle(ev({ ctrlKey: true, deltaY: 60 }), SCROLL_TAIL_MS + 130).kind, "ignore", "half a notch: not yet");
  eq(z.handle(ev({ ctrlKey: true, deltaY: 60 }), SCROLL_TAIL_MS + 170), { kind: "step", dir: -1 }, "…two halves make a step");
  const pinch = z.handle(ev({ ctrlKey: true, deltaY: -5 }), SCROLL_TAIL_MS + 210);
  eq(pinch.kind === "scale" && pinch.factor > 1 && pinch.factor < 1.1, true, "pinch zooms smoothly");
}
{
  const z = new WheelZoom(true);
  eq(z.handle(ev({ metaKey: true, deltaY: -100 }), 10_000).kind, "scroll", "Mac: ⌘ + scroll just scrolls");
  eq(z.handle(ev({ ctrlKey: true, deltaY: -4 }), 20_000).kind, "scale", "Mac: pinch zooms");
}

/* AltGr (Ctrl+Alt on Windows) types characters; it's never a shortcut. */
{
  const k = (key: string, o: KeyboardEventInit = {}) => new KeyboardEvent("keydown", { key, ctrlKey: true, altKey: true, ...o });
  // (The tests run on whatever machine CI uses, so check that platform's rules.)
  const altGr = !isMac; // Macs have no AltGr: Ctrl+Alt there is never typing
  eq([isAltGr(k("\\")), isAltGr(k("]")), isAltGr(k("@")), isAltGr(k("€"))], [altGr, altGr, altGr, altGr], "AltGr symbols are typing (off a Mac)");
  eq([isAltGr(k("-")), isAltGr(k("a")), isAltGr(new KeyboardEvent("keydown", { key: "\\", ctrlKey: true }))], [false, false, false], "real Ctrl+Alt shortcuts and Ctrl+\\ still work");
  eq([cmdKey({ ctrlKey: true, metaKey: false }), cmdKey({ ctrlKey: false, metaKey: true })], isMac ? [false, true] : [true, false], isMac ? "⌘ is the shortcut key on a Mac" : "Ctrl is the shortcut key off a Mac");
}

/* Bento's own copy is recognised on paste whatever line endings the clipboard gives back (a Mac turns CRLF into LF). */
eq(sameClipText("a\tb\r\nc\td", "a\tb\nc\td"), true, "CRLF copy, LF paste (Mac)");
eq(sameClipText("a\tb\r\nc\td", "a\tb\r\nc\td\r\n"), true, "trailing newline added");
eq(sameClipText("a\tb", "a\tc"), false, "different text isn't ours");

/* Several ranges copy together only when they line up (as in Google Sheets). */
const cell = (r: number, c: number) => ({ r0: r, c0: c, r1: r, c1: c });
eq(rangesGrid([cell(0, 0), cell(2, 0), cell(0, 2), cell(2, 2)]), { rows: [0, 2], cols: [0, 2] }, "a 2×2 grid of cells");
eq(rangesGrid([{ r0: 0, c0: 0, r1: 9, c1: 1 }, { r0: 0, c0: 3, r1: 9, c1: 4 }])?.cols, [0, 1, 3, 4], "same rows, gap between columns");
eq(rangesGrid([cell(0, 0), cell(2, 2)]), null, "diagonal cells don't line up");
eq(rangesGrid([cell(0, 0), cell(0, 2), cell(2, 0)]), null, "a missing corner doesn't line up");
eq(rangesGrid([{ r0: 0, c0: 0, r1: 2, c1: 2 }, cell(1, 1)]), null, "overlapping ranges don't");
eq(rangesGrid([cell(1, 1), cell(1, 1), cell(1, 3)]), { rows: [1], cols: [1, 3] }, "the same range twice counts once");

/* Dialogs: Enter presses the focused button, not always the main one (U1). */
(async () => {
  const key = (k: string, shift = false) => window.dispatchEvent(new KeyboardEvent("keydown", { key: k, shiftKey: shift, bubbles: true }));
  const buttons = () => [...document.querySelectorAll<HTMLButtonElement>(".modal button")];
  const ask = () => modal("Save as plain CSV?", "…", [{ label: "Cancel", value: "cancel" }, { label: "Save CSV", value: "csv", primary: true }]);

  let p = ask();
  key("Enter");
  eq(await p, "csv", "Enter with the main button focused presses it");

  p = ask();
  buttons()[0].focus();
  key("Enter");
  eq(await p, "cancel", "Enter with Cancel focused presses Cancel");

  p = ask();
  const box = document.querySelector(".modal")!;
  eq([box.getAttribute("aria-modal"), !!document.getElementById(box.getAttribute("aria-labelledby") ?? "")], ["true", true], "the dialog is marked modal and labelled by its title");
  key("Escape");
  eq(await p, null, "Escape cancels");

  done("INPUT");
})();

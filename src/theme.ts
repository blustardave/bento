/**
 * Themes: System / Light / Dark, or any point in between (the slider in the
 * theme button's popover), plus Sunset: the sheet itself stays light while
 * everything round it follows the theme.
 *
 * In between, the colours are blended from the stylesheet's own themes.
 * A straight blend passes through a flat mid-grey where neither dark nor
 * light text reads, so the slider has two halves: the left dims Light a
 * little (its text darkening to keep up), the right runs Dusk → Dark. Text
 * changes from dark to light once, in the middle.
 */
import { applyAccent } from "./accent";

export type ThemePref = "system" | "light" | "dark" | "custom";
export type Mode = "light" | "dusk" | "dark";

const KEY = "bento.theme", MIX = "bento.themeMix", SUNSET = "bento.sunset";

export function themePref(): ThemePref {
  const t = localStorage.getItem(KEY);
  return t === "light" || t === "dark" || t === "custom" ? t : "system"; // "dusk" is retired: System
}
export function themeMix(): number {
  const v = Number(localStorage.getItem(MIX));
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.5;
}
export const sunset = () => localStorage.getItem(SUNSET) === "on";

export function setThemePref(t: ThemePref, mix?: number) {
  localStorage.setItem(KEY, t);
  if (mix !== undefined) localStorage.setItem(MIX, String(Math.round(mix * 1000) / 1000));
}
export const setSunset = (on: boolean) => localStorage.setItem(SUNSET, on ? "on" : "off");

const systemDark = () => matchMedia("(prefers-color-scheme: dark)").matches;

/** How dark everything round the sheet is: 0 = Light, 1 = Dark. */
export function currentMix(): number {
  const t = themePref();
  return t === "custom" ? themeMix() : t === "dark" || (t === "system" && systemDark()) ? 1 : 0;
}

/* ------------------------------ blending ------------------------------ */

const TEXT = ["--text", "--text-2", "--muted", "--on-accent", "--error"];
const OTHER = ["--bg", "--surface", "--surface-2", "--raised", "--line", "--line-strong", "--chrome", "--chrome-hover", "--chrome-glass", "--match", "--scrim"];
/** Left to applyAccent (it may be a custom accent), and strings we can't blend. */
const ALL = [...TEXT, ...OTHER];

type RGBA = [number, number, number, number];
let table: Record<Mode, Record<string, RGBA>> | null = null;

function parse(v: string): RGBA | null {
  v = v.trim();
  let m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) { const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1]; }
  m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/i.exec(v);
  return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : null;
}
const hex2 = (n: number) => Math.round(n).toString(16).padStart(2, "0");
// Opaque colours as hex: the window's own background (native) only takes hex.
const css = (c: RGBA) => c[3] >= 1 ? "#" + c.slice(0, 3).map(hex2).join("") : `rgba(${c.slice(0, 3).map(Math.round).join(", ")}, ${+c[3].toFixed(3)})`;
const lerp = (a: RGBA, b: RGBA, t: number): RGBA => [0, 1, 2, 3].map((i) => a[i] + (b[i] - a[i]) * t) as RGBA;

/** Read each theme's colours from the stylesheet (once), so they're written in one place. */
function themes() {
  if (table) return table;
  const out = {} as Record<Mode, Record<string, RGBA>>;
  for (const mode of ["light", "dusk", "dark"] as Mode[]) {
    const probe = document.createElement("div");
    probe.dataset.theme = mode;
    probe.style.display = "none";
    document.body.append(probe);
    const s = getComputedStyle(probe);
    out[mode] = {};
    for (const v of ALL) { const c = parse(s.getPropertyValue(v)); if (c) out[mode][v] = c; }
    probe.remove();
  }
  return (table = out);
}

/** How far the left half dims Light towards Dusk, at most. */
const DIM = 0.3;

/** A colour at `m`: Light dimmed for m < ½, Dusk → Dark from ½. */
function at(v: string, m: number): RGBA | null {
  const t = themes();
  if (m < 0.5) {
    const a = t.light[v], b = t.dusk[v];
    return a && b ? lerp(a, b, m * 2 * DIM) : null;
  }
  const a = t.dusk[v], b = t.dark[v];
  return a && b ? lerp(a, b, (m - 0.5) * 2) : null;
}

/** Text on the dimmed light side: the paler greys move towards the main text colour. */
function lightText(v: string, m: number): RGBA | null {
  const t = themes().light, c = t[v], ink = t["--text"];
  if (!c || !ink || v === "--on-accent" || v === "--error") return c ?? null;
  return lerp(c, ink, m * 2 * 0.5);
}

/** Which stylesheet theme a mix is closest to: decides text, shadows, palettes and the accent. */
export function modeFor(m: number): Mode {
  return m < 0.5 ? "light" : m < 0.75 ? "dusk" : "dark";
}

/* ------------------------------ applying ------------------------------ */

export interface Applied { chrome: Mode; sheet: Mode; mix: number }

/** Put the chosen theme on the page: the whole window, and the sheet when Sunset keeps it light. */
export function applyThemeToPage(accent: string, sheetEl: HTMLElement): Applied {
  const root = document.documentElement;
  const m = currentMix();
  const mode = modeFor(m);
  root.dataset.theme = mode;
  for (const v of ALL) root.style.removeProperty(v);
  if (m > 0 && m < 1) {
    for (const v of OTHER) { const c = at(v, m); if (c) root.style.setProperty(v, css(c)); }
    for (const v of TEXT) { const c = m < 0.5 ? lightText(v, m) : at(v, m); if (c) root.style.setProperty(v, css(c)); }
  }
  applyAccent(accent, mode, root);
  // Sunset: the sheet keeps the light theme whatever's round it.
  const light = sunset() && mode !== "light";
  if (light) sheetEl.dataset.theme = "light"; else delete sheetEl.dataset.theme;
  applyAccent(light ? accent : "clay", "light", sheetEl);
  return { chrome: mode, sheet: light ? "light" : mode, mix: m };
}

/** The theme the sheet (cells, charts, cell colours) is drawn in. */
export function sheetMode(): Mode {
  const main = document.getElementById("main");
  const t = (main?.dataset.theme ?? document.documentElement.dataset.theme) as Mode | undefined;
  return t === "dusk" || t === "dark" ? t : "light";
}

/** The theme of everything round the sheet (tabs, menus). */
export function chromeMode(): Mode {
  const t = document.documentElement.dataset.theme;
  return t === "dusk" || t === "dark" ? t : "light";
}

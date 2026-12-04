/**
 * Themes: System / Light / Dark, or any point in between (the slider in the
 * theme button's popover), plus Sunset: the sheet itself stays light while
 * everything round it follows the theme.
 *
 * In between, the page colour moves smoothly from Light through Dusk to
 * Dark (blended in OKLab, so it moves evenly to the eye). Everything else is
 * placed relative to it rather than blended on its own: a line is "this far
 * from the page towards the text", in every theme. Blending each colour
 * separately let lines and panels fade into the page halfway (Light's lines
 * are darker than its page, Dusk's lighter, so somewhere they matched it).
 * Text can't fade from dark to light without vanishing on the way, so it
 * switches once, where both read equally well, and everything placed
 * relative to it follows.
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

/* ------------------------------ colours ------------------------------ */

type RGBA = [number, number, number, number];
type Lab = [number, number, number, number]; // OKLab + alpha

function parse(v: string): RGBA | null {
  v = v.trim();
  let m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) { const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1]; }
  m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/i.exec(v);
  return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : null;
}
const hex2 = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, "0");
// Opaque colours as hex: the window's own background (native) only takes hex.
const css = (c: RGBA) => c[3] >= 0.999 ? "#" + c.slice(0, 3).map(hex2).join("") : `rgba(${c.slice(0, 3).map((x) => Math.round(Math.min(255, Math.max(0, x)))).join(", ")}, ${+c[3].toFixed(3)})`;

const toLin = (x: number) => { x /= 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };

function lab(c: RGBA): Lab {
  const r = toLin(c[0]), g = toLin(c[1]), b = toLin(c[2]);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s, c[3]];
}
function rgb(c: Lab): RGBA {
  const l = (c[0] + 0.3963377774 * c[1] + 0.2158037573 * c[2]) ** 3;
  const m = (c[0] - 0.1055613458 * c[1] - 0.0638541728 * c[2]) ** 3;
  const s = (c[0] - 0.0894841775 * c[1] - 1.291485548 * c[2]) ** 3;
  const out = (x: number) => { x = Math.min(1, Math.max(0, x)); return 255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055); };
  return [out(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), out(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), out(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s), c[3]];
}
const mixLab = (a: Lab, b: Lab, t: number): Lab => [0, 1, 2, 3].map((i) => a[i] + (b[i] - a[i]) * t) as Lab;

/* --------------------------- the three themes --------------------------- */

/** The page colour; everything in PLACED is put relative to it and the text. */
const BG = "--bg", INK = "--text";
/** Secondary text: placed a share of the way from the page to the text. */
const SHARED = ["--text-2", "--muted"];
/**
 * Lines, panels, bars: placed a fixed step from the page towards the text.
 * (A share of the way shrinks to nothing on a mid-grey page, where page and
 * text are closest: lines went faint.)
 */
const STEPPED = ["--surface", "--surface-2", "--line", "--line-strong", "--chrome", "--chrome-hover"];
const PLACED = [...SHARED, ...STEPPED];
/** Simply blended. */
const BLENDED = ["--raised", "--match", "--scrim", "--error", "--on-accent",
  "--accent", "--accent-text", "--accent-soft", "--accent-softer", "--sel-fill", "--sel-head", "--sel-head-strong"];
const ALL = [BG, INK, ...PLACED, ...BLENDED];
const MODES: Mode[] = ["light", "dusk", "dark"];

interface ThemeColours { col: Record<string, Lab>; share: Record<string, number> }
let cache: { accent: string; themes: Record<Mode, ThemeColours> } | null = null;

/** Read each theme's colours from the stylesheet (and the accent's), so they're written in one place. */
function themes(accent: string): Record<Mode, ThemeColours> {
  if (cache?.accent === accent) return cache.themes;
  const out = {} as Record<Mode, ThemeColours>;
  for (const mode of MODES) {
    const probe = document.createElement("div");
    probe.dataset.theme = mode;
    probe.style.display = "none";
    document.body.append(probe);
    applyAccent(accent, mode, probe);
    const s = getComputedStyle(probe);
    const col: Record<string, Lab> = {};
    for (const v of ALL) { const c = parse(s.getPropertyValue(v)); if (c) col[v] = lab(c); }
    probe.remove();
    // How far each placed colour sits from the page towards the text, by
    // lightness: a share of the way for text, a step for lines and panels.
    const share: Record<string, number> = {};
    const bg = col[BG][0], ink = col[INK][0];
    for (const v of SHARED) if (col[v]) share[v] = (col[v][0] - bg) / (ink - bg);
    for (const v of STEPPED) if (col[v]) share[v] = (col[v][0] - bg) * Math.sign(ink - bg);
    out[mode] = { col, share };
  }
  cache = { accent, themes: out };
  return out;
}

/** Between which two themes, and how far: Light → Dusk for m ≤ ½, Dusk → Dark after. */
const span = (m: number): [Mode, Mode, number] => m <= 0.5 ? ["light", "dusk", m * 2] : ["dusk", "dark", (m - 0.5) * 2];

function contrast(a: Lab, b: Lab): number {
  const y = (c: Lab) => { const r = rgb(c); return 0.2126 * toLin(r[0]) + 0.7152 * toLin(r[1]) + 0.0722 * toLin(r[2]); };
  const x = y(a), z = y(b);
  return (Math.max(x, z) + 0.05) / (Math.min(x, z) + 0.05);
}

/** Every colour at `m`, and whether the text is the dark (Light theme's) kind. */
function coloursAt(m: number, accent: string): { vars: Record<string, string>; darkText: boolean } {
  const t = themes(accent);
  const [a, b, f] = span(m);
  const bg = mixLab(t[a].col[BG], t[b].col[BG], f);
  // Text: Light's dark text, or the blended light text of Dusk → Dark, whichever reads better here.
  const darkInk = t.light.col[INK];
  const lightInk = m <= 0.5 ? t.dusk.col[INK] : mixLab(t.dusk.col[INK], t.dark.col[INK], f);
  const darkText = contrast(darkInk, bg) >= contrast(lightInk, bg);
  const ink = darkText ? darkInk : lightInk;
  const vars: Record<string, string> = { [BG]: css(rgb(bg)), [INK]: css(rgb(ink)) };
  for (const v of PLACED) {
    const sa = t[a].share[v], sb = t[b].share[v];
    if (sa === undefined || sb === undefined) continue;
    // The share (or step), blended; the hue and saturation from the blended theme colour.
    const share = sa + (sb - sa) * f;
    const tint = mixLab(t[a].col[v], t[b].col[v], f);
    const c: Lab = SHARED.includes(v) ? mixLab(bg, ink, share) : [bg[0] + share * Math.sign(ink[0] - bg[0]), bg[1], bg[2], 1];
    vars[v] = css(rgb([c[0], tint[1] * 0.5 + c[1] * 0.5, tint[2] * 0.5 + c[2] * 0.5, tint[3]]));
  }
  for (const v of BLENDED) {
    const x = t[a].col[v], y = t[b].col[v];
    if (x && y) vars[v] = css(rgb(mixLab(x, y, f)));
  }
  return { vars, darkText };
}

/* ------------------------------ applying ------------------------------ */

export interface Applied { chrome: Mode; sheet: Mode; mix: number }

let switchTimer = 0;

/** Put the chosen theme on the page: the whole window, and the sheet when Sunset keeps it light. */
export function applyThemeToPage(accent: string, sheetEl: HTMLElement): Applied {
  const root = document.documentElement;
  // Everything changes colour at once: with transitions left on, the things
  // that fade (tabs, buttons) would lag behind the rest and seem to flash.
  root.classList.add("theme-switch");
  const m = currentMix();
  for (const v of ALL) root.style.removeProperty(v);
  let mode: Mode;
  if (m <= 0 || m >= 1) {
    mode = m <= 0 ? "light" : "dark";
    applyAccent(accent, mode, root);
  } else {
    const { vars, darkText } = coloursAt(m, accent);
    // The stylesheet theme it's closest to: shadows, form controls, cell colour palettes.
    mode = darkText ? "light" : m < 0.75 ? "dusk" : "dark";
    for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
  }
  root.dataset.theme = mode;
  // Sunset: the sheet keeps the light theme whatever's round it.
  const light = sunset() && mode !== "light";
  if (light) sheetEl.dataset.theme = "light"; else delete sheetEl.dataset.theme;
  applyAccent(light ? accent : "clay", "light", sheetEl);
  void root.offsetHeight; // apply the new colours now, while transitions are off
  clearTimeout(switchTimer);
  switchTimer = window.setTimeout(() => root.classList.remove("theme-switch"), 50);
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

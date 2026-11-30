/** The slim tools row under the title bar. */
import { el } from "./util";
import { ICONS } from "./icons";

/** Default drawn size of toolbar icons, in CSS px. */
export const ICON_SIZE = 18;

export type IconName = keyof typeof ICONS;

/**
 * A toolbar icon (Material Symbols, see icons.ts), drawn as filled shapes.
 * The colour icons keep a `.swatch` bar that toolButton().set() paints.
 */
export function icon(name: IconName, size = ICON_SIZE): SVGElement {
  const span = document.createElement("span");
  span.innerHTML = `<svg class="ms" viewBox="0 -960 960 960" width="${size}" height="${size}" aria-hidden="true">${ICONS[name]}</svg>`;
  return span.firstElementChild as SVGElement;
}

export interface ToolButton {
  el: HTMLButtonElement;
  set(state: { disabled?: boolean; on?: boolean; text?: string; icon?: IconName; swatch?: string | null }): void;
}

export function toolButton(opts: {
  icon?: IconName;
  text?: string;
  /** A styled letter (B, I, U, S) instead of an icon. */
  glyph?: string;
  glyphClass?: string;
  title: string;
  caret?: boolean;
  onClick: (b: HTMLButtonElement) => void;
}): ToolButton {
  const b = el("button", { class: "tb", title: opts.title, "aria-label": opts.title });
  let ico: SVGElement | null = opts.icon ? icon(opts.icon) : null;
  if (ico) b.append(ico);
  if (opts.glyph) b.append(el("span", { class: "glyph " + (opts.glyphClass ?? ""), text: opts.glyph }));
  const txt = opts.text !== undefined ? el("span", { class: "txt", text: opts.text }) : null;
  if (txt) b.append(txt);
  if (opts.caret) { const c = icon("caret", 10); c.classList.add("caret"); b.append(c); }
  // Keep keyboard focus in the grid when clicking toolbar buttons.
  b.addEventListener("pointerdown", (e) => e.preventDefault());
  b.addEventListener("click", () => opts.onClick(b));
  return {
    el: b,
    set(s) {
      if (s.disabled !== undefined) b.disabled = s.disabled;
      if (s.on !== undefined) b.classList.toggle("on", s.on);
      if (s.text !== undefined && txt) txt.textContent = s.text;
      if (s.icon && ico) { const n = icon(s.icon); ico.replaceWith(n); ico = n; }
      if (s.swatch !== undefined && ico) {
        const sw = ico.querySelector<SVGRectElement>(".swatch");
        if (sw) { sw.style.fill = s.swatch ?? "var(--line-strong)"; sw.style.stroke = "none"; }
      }
    },
  };
}

export const divider = () => el("span", { class: "div" });
export const grow = () => el("span", { class: "grow" });

/**
 * A picture of a sheet for its Finder icon, as a Numbers file has: a white
 * card showing the first rows and columns, the header row shaded, cell fills
 * and bold text kept. Drawn in light colours whatever the app's theme, since
 * it's seen in Finder, not in Bento.
 */
import type { Book } from "./doc";
import { resolveColor } from "./format";

const FONT = `"Segoe UI", system-ui, -apple-system, "Helvetica Neue", sans-serif`;

const SIZE = 512;
/** The card: landscape, like a Numbers preview. */
const CARD = { x: 16, y: 86, w: 480, h: 340, r: 14 };
const ROW_H = 24;
const HEAD_W = 30; // the row-number strip down the left
const TOP_H = 20; // the column-letter strip along the top
const MAX_COLS = 12;

export async function sheetPreview(book: Book): Promise<Uint8Array | null> {
  const doc = book.sheets[0];
  if (!doc || typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  // The card, with a soft shadow.
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.18)";
  ctx.shadowBlur = 14;
  ctx.shadowOffsetY = 4;
  ctx.fillStyle = "#ffffff";
  roundRect(ctx, CARD.x, CARD.y, CARD.w, CARD.h, CARD.r);
  ctx.fill();
  ctx.restore();
  ctx.save();
  roundRect(ctx, CARD.x, CARD.y, CARD.w, CARD.h, CARD.r);
  ctx.clip();

  // Columns at a fixed scale, as many as fit.
  const scale = 0.62;
  const left = CARD.x + HEAD_W, top = CARD.y + TOP_H;
  const xs: number[] = [left];
  for (let c = 0; c < MAX_COLS && xs[xs.length - 1] < CARD.x + CARD.w; c++) {
    xs.push(xs[xs.length - 1] + Math.max(24, (doc.width(c) || 0) * scale));
  }
  const cols = xs.length - 1;
  const rows = Math.ceil((CARD.h - TOP_H) / ROW_H);
  const header = doc.frozenRows > 0 ? Math.min(doc.frozenRows, rows) : 0;

  // Strips: column letters along the top, row numbers down the side.
  ctx.fillStyle = "#f1f1f3";
  ctx.fillRect(CARD.x, CARD.y, CARD.w, TOP_H);
  ctx.fillRect(CARD.x, CARD.y, HEAD_W, CARD.h);

  for (let r = 0; r < rows; r++) {
    const dr = doc.dataRow(r);
    const y = top + r * ROW_H;
    if (r < header) { ctx.fillStyle = "#e9eaee"; ctx.fillRect(left, y, CARD.x + CARD.w - left, ROW_H); }
    for (let c = 0; c < cols; c++) {
      const s = doc.style(dr, c);
      const fill = s.fill ? resolveColor(s.fill, "light") : null;
      if (fill) { ctx.fillStyle = fill; ctx.fillRect(xs[c], y, xs[c + 1] - xs[c], ROW_H); }
      const text = dr < doc.rows.length ? doc.display(dr, c) : "";
      if (!text) continue;
      ctx.save();
      ctx.beginPath();
      ctx.rect(xs[c] + 3, y, xs[c + 1] - xs[c] - 6, ROW_H);
      ctx.clip();
      ctx.font = `${s.b || r < header ? "600 " : ""}13px ${FONT}`;
      ctx.fillStyle = (s.color ? resolveColor(s.color, "light") : null) ?? "#2b2b2b";
      ctx.textBaseline = "middle";
      const numeric = s.ha === "r" || (!s.ha && /^-?[\d.,]+%?$/.test(text));
      ctx.textAlign = numeric ? "right" : s.ha === "c" ? "center" : "left";
      const tx = numeric ? xs[c + 1] - 4 : s.ha === "c" ? (xs[c] + xs[c + 1]) / 2 : xs[c] + 4;
      ctx.fillText(text.split("\n")[0], tx, y + ROW_H / 2 + 0.5);
      ctx.restore();
    }
  }

  // Grid lines.
  ctx.strokeStyle = "#dcdce0";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let r = 0; r <= rows; r++) { const y = Math.round(top + r * ROW_H) + 0.5; ctx.moveTo(CARD.x, y); ctx.lineTo(CARD.x + CARD.w, y); }
  for (const x of xs) { const xx = Math.round(x) + 0.5; ctx.moveTo(xx, CARD.y); ctx.lineTo(xx, CARD.y + CARD.h); }
  ctx.stroke();
  if (header) {
    // A firmer line under the frozen header, as in the grid.
    ctx.strokeStyle = "#b9bac1";
    ctx.beginPath();
    const y = Math.round(top + header * ROW_H) + 0.5;
    ctx.moveTo(CARD.x, y); ctx.lineTo(CARD.x + CARD.w, y);
    ctx.stroke();
  }
  ctx.restore();

  // A hairline round the card.
  ctx.strokeStyle = "rgba(0,0,0,0.12)";
  ctx.lineWidth = 1;
  roundRect(ctx, CARD.x + 0.5, CARD.y + 0.5, CARD.w - 1, CARD.h - 1, CARD.r);
  ctx.stroke();

  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/png"));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

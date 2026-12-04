/**
 * Bento Words: how pictures and tables are drawn in the editor (ProseMirror
 * node views), with the handles that resize them.
 *
 * A picture is as wide as it says (a share of the text's width), or its own
 * size up to the full width; dragging its corner sets the share. A table is
 * always as wide as the text; its columns keep their widths as proportions
 * (stored as CSS pixels at 100%, as prosemirror-tables does), and dragging a
 * border between two columns moves width from one to the other.
 */
import type { Node as PMNode } from "prosemirror-model";
import type { EditorView, NodeView, ViewMutationRecord } from "prosemirror-view";
import { TableMap } from "prosemirror-tables";
import { el } from "./util";

/** A picture between paragraphs. */
export class ImageView implements NodeView {
  dom: HTMLElement;
  private frame: HTMLElement;
  private img: HTMLImageElement;
  private handle: HTMLElement;

  constructor(private node: PMNode, private view: EditorView, private getPos: () => number | undefined, private onLoad: () => void) {
    this.img = el("img", { draggable: "false" }) as HTMLImageElement;
    this.img.addEventListener("load", () => { this.frame.style.setProperty("--nw", String(this.img.naturalWidth || 300)); this.onLoad(); });
    this.handle = el("span", { class: "img-handle", "aria-hidden": "true" });
    this.frame = el("span", { class: "frame" }, this.img, this.handle);
    this.dom = el("div", { class: "page-img" }, this.frame);
    this.handle.addEventListener("mousedown", (e) => this.resize(e));
    this.draw(node);
  }

  private draw(node: PMNode) {
    this.node = node;
    const a = node.attrs;
    if (this.img.getAttribute("src") !== a.src) this.img.src = a.src;
    this.img.alt = a.alt;
    this.dom.dataset.align = a.align;
    this.frame.style.width = a.width === null ? "" : `${a.width * 100}%`;
    this.frame.classList.toggle("natural", a.width === null);
  }

  /** Drag the corner: the picture follows the pointer, and keeps its shape. */
  private resize(e: MouseEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const total = this.dom.getBoundingClientRect().width;
    const startW = this.frame.getBoundingClientRect().width, startX = e.clientX;
    // A centred picture grows on both sides; a right-aligned one has its handle on the left.
    const k = this.node.attrs.align === "center" ? 2 : this.node.attrs.align === "right" ? -1 : 1;
    let w = startW;
    this.dom.classList.add("resizing");
    const move = (ev: MouseEvent) => {
      w = Math.min(total, Math.max(total * 0.05, startW + (ev.clientX - startX) * k));
      this.frame.style.width = `${w}px`;
    };
    const up = () => {
      window.removeEventListener("mousemove", move, true);
      window.removeEventListener("mouseup", up, true);
      this.dom.classList.remove("resizing");
      const pos = this.getPos();
      const width = Math.round((w / total) * 1000) / 1000;
      if (pos === undefined || width === this.node.attrs.width) { this.draw(this.node); return; }
      this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { ...this.node.attrs, width }));
    };
    window.addEventListener("mousemove", move, true);
    window.addEventListener("mouseup", up, true);
  }

  update(node: PMNode) {
    if (node.type !== this.node.type) return false;
    this.draw(node);
    return true;
  }
  selectNode() { this.dom.classList.add("selected"); }
  deselectNode() { this.dom.classList.remove("selected"); }
  stopEvent(e: Event) { return e.target === this.handle; }
  ignoreMutation() { return true; }
}

/** Each column's stored width (0 where none is set), from the table's first row. */
export function columnWidths(table: PMNode): number[] {
  const out: number[] = [];
  table.firstChild?.forEach((cell) => {
    const span = cell.attrs.colspan as number, cw = cell.attrs.colwidth as number[] | null;
    for (let j = 0; j < span; j++) out.push(cw?.[j] ?? 0);
  });
  return out;
}

/** The columns as shares of the table's width: set ones in proportion, the rest an even share. */
function shares(widths: number[]): number[] {
  const set = widths.filter((w) => w > 0);
  const fill = set.length ? set.reduce((a, b) => a + b, 0) / set.length : 1;
  const ws = widths.map((w) => (w > 0 ? w : fill));
  const sum = ws.reduce((a, b) => a + b, 0) || 1;
  return ws.map((w) => w / sum);
}

/** A table: always the text's width, with its columns in proportion. */
export class TableView implements NodeView {
  dom: HTMLElement;
  contentDOM: HTMLElement;
  private table: HTMLTableElement;
  private colgroup: HTMLElement;
  private pct: number[] = [];
  /** The column border under the pointer (1 = between the first and second), or 0. */
  private hover = 0;

  constructor(private node: PMNode, private view: EditorView, private getPos: () => number | undefined, private zoom: () => number) {
    this.table = document.createElement("table");
    this.colgroup = document.createElement("colgroup");
    this.contentDOM = document.createElement("tbody");
    this.table.append(this.colgroup, this.contentDOM);
    this.dom = el("div", { class: "tableWrapper" }, this.table);
    this.cols(node);
    this.table.addEventListener("mousemove", (e) => this.findBorder(e));
    this.table.addEventListener("mouseleave", () => this.setHover(0));
    this.table.addEventListener("mousedown", (e) => this.dragBorder(e));
  }

  private cols(node: PMNode) {
    this.node = node;
    this.pct = shares(columnWidths(node));
    const want = this.pct.length;
    while (this.colgroup.childElementCount > want) this.colgroup.lastChild!.remove();
    while (this.colgroup.childElementCount < want) this.colgroup.append(document.createElement("col"));
    this.pct.forEach((p, i) => { (this.colgroup.children[i] as HTMLElement).style.width = `${p * 100}%`; });
  }

  private setHover(k: number) {
    if (k === this.hover) return;
    this.hover = k;
    this.table.classList.toggle("col-resize", k > 0);
  }

  private findBorder(e: MouseEvent) {
    if (e.buttons) return;
    const r = this.table.getBoundingClientRect();
    let x = r.left, k = 0;
    for (let i = 0; i < this.pct.length - 1; i++) {
      x += this.pct[i] * r.width;
      if (Math.abs(e.clientX - x) <= 4) { k = i + 1; break; }
    }
    this.setHover(k);
  }

  private dragBorder(e: MouseEvent) {
    const k = this.hover;
    if (!k || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const width = this.table.getBoundingClientRect().width;
    const px = this.pct.map((p) => p * width);
    const a = k - 1, b = k, pair = px[a] + px[b], min = Math.min(pair / 2, 24 * this.zoom());
    const startA = px[a], startX = e.clientX;
    document.body.classList.add("col-resizing");
    const move = (ev: MouseEvent) => {
      px[a] = Math.min(pair - min, Math.max(min, startA + ev.clientX - startX));
      px[b] = pair - px[a];
      (this.colgroup.children[a] as HTMLElement).style.width = `${(px[a] / width) * 100}%`;
      (this.colgroup.children[b] as HTMLElement).style.width = `${(px[b] / width) * 100}%`;
    };
    const up = () => {
      window.removeEventListener("mousemove", move, true);
      window.removeEventListener("mouseup", up, true);
      document.body.classList.remove("col-resizing");
      const pos = this.getPos();
      if (pos === undefined || Math.abs(px[a] - startA) < 0.5) { this.cols(this.node); return; }
      // Stored at 100%, so the proportions hold at any zoom.
      const z = this.zoom();
      const widths = px.map((w) => Math.max(10, Math.min(5000, Math.round(w / z))));
      const map = TableMap.get(this.node);
      const tr = this.view.state.tr;
      this.node.forEach((row, rowOff) => row.forEach((cell, cellOff) => {
        const rel = 1 + rowOff + 1 + cellOff; // inside the table
        const col = map.colCount(rel - 1);
        const span = cell.attrs.colspan as number;
        tr.setNodeMarkup(pos + rel, undefined, { ...cell.attrs, colwidth: widths.slice(col, col + span) });
      }));
      this.view.dispatch(tr);
    };
    window.addEventListener("mousemove", move, true);
    window.addEventListener("mouseup", up, true);
  }

  update(node: PMNode) {
    if (node.type !== this.node.type) return false;
    this.cols(node);
    return true;
  }

  ignoreMutation(m: ViewMutationRecord) {
    if (m.type === "selection") return false;
    const t = m.target as Node;
    return m.type === "attributes" ? t === this.table || t === this.dom || this.colgroup.contains(t) : this.colgroup.contains(t);
  }
}

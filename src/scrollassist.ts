/**
 * Scroll catch-up (Mac trackpads).
 *
 * The sheet scrolls natively, bounce and all. But a Mac's scroll view drops
 * movement in two cases, measured with the scroll logger:
 * - while the sheet is still bouncing back from an edge, a new swipe in the
 *   other direction does nothing until the bounce ends (or you let go);
 * - on a diagonal swipe it keeps only the main direction.
 * The trackpad's wheel events still say how far you asked to go, so when one
 * direction is asked for and the sheet hasn't moved that way for a moment,
 * although it could, Bento moves it that way itself. As soon as the native
 * scrolling moves that way again, it takes over.
 */

/** Movement asked for (px) without the sheet moving, before catching up. */
const ASKED_PX = 14;
/**
 * A direction only counts when it's at least this share of the swipe. A
 * straight up-and-down swipe drifts sideways by a pixel or two, which the Mac
 * rightly ignores: catching up on that drift jolted the sheet sideways
 * mid-scroll (felt as stutter).
 */
const SHARE = 0.4;
/** …for at least this long (shorter than a stall anyone notices). */
const STALL_MS = 45;
/** A pause between wheel events this long starts a new swipe. */
const GESTURE_GAP_MS = 220;

type Axis = "x" | "y";

export class ScrollAssist {
  private last = { x: 0, y: 0 };
  private movedAt = { x: 0, y: 0 };
  private pending = { x: 0, y: 0 };
  private since = { x: 0, y: 0 };
  /** Catching up on this axis: apply each wheel delta directly until native moves again. */
  private driving = { x: false, y: false };
  /** Positions we set ourselves (so our own moves don't count as native ones). */
  private ours = { x: NaN, y: NaN };
  private lastWheel = 0;

  constructor(private sc: HTMLElement, wheelTarget: HTMLElement) {
    this.last = { x: sc.scrollLeft, y: sc.scrollTop };
    wheelTarget.addEventListener("wheel", (e) => this.onWheel(e), { passive: true });
    sc.addEventListener("scroll", () => this.onScroll(), { passive: true });
  }

  private pos(a: Axis) { return a === "x" ? this.sc.scrollLeft : this.sc.scrollTop; }
  private max(a: Axis) { return a === "x" ? this.sc.scrollWidth - this.sc.clientWidth : this.sc.scrollHeight - this.sc.clientHeight; }

  private onScroll() {
    const now = performance.now();
    for (const a of ["x", "y"] as const) {
      const p = this.pos(a);
      if (p === this.last[a]) continue;
      this.last[a] = p;
      if (Math.abs(p - this.ours[a]) < 1) continue; // our own move
      // The native scrolling moved this way: it's in charge again.
      this.movedAt[a] = now;
      this.pending[a] = 0;
      this.driving[a] = false;
    }
  }

  private onWheel(e: WheelEvent) {
    if (e.ctrlKey || e.metaKey) return; // zooming, not scrolling
    const now = performance.now();
    if (now - this.lastWheel > GESTURE_GAP_MS) {
      this.pending = { x: 0, y: 0 };
      this.driving = { x: false, y: false };
    }
    this.lastWheel = now;
    const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.sc.clientHeight : 1;
    let dx = e.deltaX * k, dy = e.deltaY * k;
    if (e.shiftKey && !dx) { dx = dy; dy = 0; } // Shift + mouse wheel goes sideways
    for (const a of ["x", "y"] as const) {
      const d = a === "x" ? dx : dy, other = a === "x" ? dy : dx;
      // Drift, not a direction being asked for: it also breaks a run of asking.
      if (Math.abs(d) < 0.5 || Math.abs(d) < SHARE * Math.abs(other)) { this.pending[a] = 0; continue; }
      const p = this.pos(a), m = this.max(a);
      // Only within the sheet: past an edge is the bounce's business.
      if ((d < 0 && p <= 0) || (d > 0 && p >= m - 0.5)) continue;
      if (this.driving[a]) { this.move(a, d); continue; }
      if (now - this.movedAt[a] < STALL_MS) { this.pending[a] = 0; continue; } // native is moving this way
      if (!this.pending[a]) this.since[a] = now;
      this.pending[a] += d;
      // Asked for a while, and the sheet hasn't moved this way: catch up.
      if (Math.abs(this.pending[a]) >= ASKED_PX && now - this.since[a] >= STALL_MS) {
        this.driving[a] = true;
        this.move(a, this.pending[a]);
        this.pending[a] = 0;
      }
    }
  }

  private move(a: Axis, d: number) {
    const next = Math.max(0, Math.min(this.max(a), this.pos(a) + d));
    this.ours[a] = next;
    if (a === "x") this.sc.scrollLeft = next; else this.sc.scrollTop = next;
  }
}

/**
 * Filter conditions ("Filter by condition", as in Google Sheets): show only
 * rows whose cell in a column is empty, contains some text, is greater than a
 * number, falls before a date, and so on. Checked against the text the cell
 * shows, so it agrees with what's on screen.
 */
import { parseDate } from "./format";
import { parseNum } from "./util";

export type CondOp =
  | "empty" | "notEmpty"
  | "contains" | "notContains" | "starts" | "ends" | "is" | "isNot"
  | "gt" | "ge" | "lt" | "le" | "eq" | "ne" | "between" | "notBetween"
  | "before" | "after" | "on";

export interface FilterCond { op: CondOp; a?: string; b?: string }

/** Menu order, with group breaks ("sep"). */
export const COND_OPS: (readonly [CondOp, string] | "sep")[] = [
  ["empty", "Is empty"], ["notEmpty", "Is not empty"], "sep",
  ["contains", "Text contains"], ["notContains", "Text does not contain"],
  ["starts", "Text starts with"], ["ends", "Text ends with"], ["is", "Text is exactly"], ["isNot", "Text is not"], "sep",
  ["gt", "Greater than"], ["ge", "Greater than or equal to"], ["lt", "Less than"], ["le", "Less than or equal to"],
  ["eq", "Is equal to"], ["ne", "Is not equal to"], ["between", "Is between"], ["notBetween", "Is not between"], "sep",
  ["before", "Date is before"], ["after", "Date is after"], ["on", "Date is"],
];

const OPS = new Set<string>(COND_OPS.filter((o) => o !== "sep").map((o) => o[0]));
export const isCondOp = (v: unknown): v is CondOp => typeof v === "string" && OPS.has(v);

/** How many values the condition needs (0, 1 or 2). */
export function condArgs(op: CondOp): number {
  return op === "empty" || op === "notEmpty" ? 0 : op === "between" || op === "notBetween" ? 2 : 1;
}

const DAY = 86_400_000;
const EPOCH = Date.UTC(1899, 11, 30);

/** A number from the text, or a date's serial when the text is a date ("4 Jan 2026" → 46026). */
function num(t: string): number {
  const n = parseNum(t);
  if (!Number.isNaN(n)) return n;
  const d = parseDate(t);
  return d ? Math.round((d.getTime() - EPOCH) / DAY) : NaN;
}

/** A date as a day number (time of day dropped), or NaN. */
function day(t: string): number {
  const d = parseDate(t);
  if (d) return Math.floor((d.getTime() - EPOCH) / DAY + 1e-9);
  const n = parseNum(t);
  return Number.isNaN(n) ? NaN : Math.floor(n);
}

/** Is a condition complete enough to filter with (its values filled in, numbers where numbers are needed)? */
export function condReady(c: FilterCond): boolean {
  const k = condArgs(c.op);
  const a = (c.a ?? "").trim(), b = (c.b ?? "").trim();
  if (k >= 1 && !a) return false;
  if (k === 2 && !b) return false;
  if (["gt", "ge", "lt", "le", "between", "notBetween"].includes(c.op)) return !Number.isNaN(num(a)) && (k < 2 || !Number.isNaN(num(b)));
  if (["before", "after", "on"].includes(c.op)) return !Number.isNaN(day(a));
  return true;
}

/** Does a cell showing `text` pass the condition? (Its row is shown.) */
export function condMatches(c: FilterCond, text: string): boolean {
  const t = text.trim();
  const a = (c.a ?? "").trim(), b = (c.b ?? "").trim();
  const lo = (s: string) => s.toLocaleLowerCase();
  switch (c.op) {
    case "empty": return t === "";
    case "notEmpty": return t !== "";
    case "contains": return lo(t).includes(lo(a));
    case "notContains": return !lo(t).includes(lo(a));
    case "starts": return lo(t).startsWith(lo(a));
    case "ends": return lo(t).endsWith(lo(a));
    case "is": return lo(t) === lo(a);
    case "isNot": return lo(t) !== lo(a);
    case "eq": case "ne": {
      // Numbers compare as numbers ("1,000" = "1000"); anything else as text.
      const x = num(t), y = num(a);
      const same = !Number.isNaN(x) && !Number.isNaN(y) ? x === y : lo(t) === lo(a);
      return c.op === "eq" ? same : !same;
    }
    case "before": case "after": case "on": {
      const x = day(t), y = day(a);
      if (Number.isNaN(x) || Number.isNaN(y)) return false;
      return c.op === "before" ? x < y : c.op === "after" ? x > y : x === y;
    }
    default: {
      const x = num(t);
      if (t === "" || Number.isNaN(x)) return false; // blanks and text aren't numbers
      const y = num(a);
      switch (c.op) {
        case "gt": return x > y;
        case "ge": return x >= y;
        case "lt": return x < y;
        case "le": return x <= y;
        case "between": case "notBetween": {
          const z = num(b);
          const inside = x >= Math.min(y, z) && x <= Math.max(y, z);
          return c.op === "between" ? inside : !inside;
        }
      }
      return true;
    }
  }
}

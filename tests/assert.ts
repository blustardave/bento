/* Shared assertions for the test files.
 *
 * eq()        deep equality that handles Map, Set, NaN, -0 and Date, and treats an
 *             object key holding `undefined` the same as a missing key.
 * ok()        a plain truthy check.
 * knownBug()  an assertion that is expected to FAIL today because of a bug listed in
 *             AUDIT.md. It prints "KNOWN" and does not fail the run. Once the bug is
 *             fixed it fails loudly, so the fixing change must turn it into eq().
 * done()      prints the summary line and sets the exit code. Call it once, after any
 *             async checks have finished.
 */

let fails = 0;
let known = 0;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

export function same(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return a === b || Object.is(a, b); // NaN equals NaN, and 0 equals -0
  if (a === b) return true;
  if (!isObj(a) || !isObj(b)) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Date) return a.getTime() === (b as unknown as Date).getTime();
  if (a instanceof Map) {
    const m = b as unknown as Map<unknown, unknown>;
    if (a.size !== m.size) return false;
    for (const [k, v] of a) if (!m.has(k) || !same(v, m.get(k))) return false;
    return true;
  }
  if (a instanceof Set) {
    const s = b as unknown as Set<unknown>;
    if (a.size !== s.size) return false;
    outer: for (const v of a) {
      if (s.has(v)) continue;
      for (const w of s) if (same(v, w)) continue outer;
      return false;
    }
    return true;
  }
  if (ArrayBuffer.isView(a)) {
    const x = a as unknown as ArrayLike<number>, y = b as unknown as ArrayLike<number>;
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    return true;
  }
  if (Array.isArray(a)) {
    const y = b as unknown as unknown[];
    if (a.length !== y.length) return false;
    for (let i = 0; i < a.length; i++) if (!same(a[i], y[i])) return false;
    return true;
  }
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!same(a[k], b[k])) return false;
  return true;
}

export function show(v: unknown): string {
  const seen = new WeakSet<object>();
  const walk = (x: unknown): unknown => {
    if (typeof x === "number") return Number.isNaN(x) ? "NaN" : Object.is(x, -0) ? "-0" : x === Infinity ? "Infinity" : x === -Infinity ? "-Infinity" : x;
    if (x === undefined) return "undefined";
    if (!isObj(x)) return x;
    if (seen.has(x)) return "[circular]";
    seen.add(x);
    if (x instanceof Map) return { Map: [...x].map(([k, w]) => [walk(k), walk(w)]) };
    if (x instanceof Set) return { Set: [...x].map(walk) };
    if (x instanceof Date) return { Date: x.toISOString() };
    if (ArrayBuffer.isView(x)) return { bytes: Array.from(x as unknown as ArrayLike<number>) };
    if (Array.isArray(x)) return x.map(walk);
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(x)) o[k] = walk(x[k]);
    return o;
  };
  const s = JSON.stringify(walk(v));
  return s.length > 600 ? s.slice(0, 600) + "…" : s;
}

export function eq(a: unknown, b: unknown, msg: string): void {
  if (!same(a, b)) { fails++; console.log(`FAIL ${msg}\n  got ${show(a)}\n  exp ${show(b)}`); }
}

export function ok(cond: unknown, msg: string): void {
  if (!cond) { fails++; console.log(`FAIL ${msg}`); }
}

/** `got` should equal `want`, but doesn't yet because of the AUDIT.md finding `id`. */
export function knownBug(id: string, got: unknown, want: unknown, msg: string): void {
  if (same(got, want)) {
    fails++;
    console.log(`FAIL ${msg}\n  ${id} looks fixed: this check passes now. Change knownBug("${id}", …) to eq(…).`);
  } else {
    known++;
    const got1 = show(got);
    console.log(`KNOWN ${id} ${msg} (got ${got1.length > 100 ? got1.slice(0, 100) + "…" : got1})`);
  }
}

export function failures(): number {
  return fails;
}

export function done(label: string): void {
  const extra = known ? ` (${known} known bug${known === 1 ? "" : "s"})` : "";
  console.log(fails ? `${fails} ${label} FAILURE(S)` : `${label} PASS${extra}`);
  if (fails) process.exitCode = 1;
}

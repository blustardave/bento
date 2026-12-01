/* A stand-in for src/native.ts: files live in a Map instead of on disk.
 * A test opts in with a "// @fake-native" line (see scripts/test.mjs). */
export const isTauri = true;
export const files = new Map<string, Uint8Array>();
export const log: string[] = [];
export interface FileRef { name: string; path: string | null; file?: File }
export async function recoveryDir(): Promise<string | null> { return "/rec"; }
export async function writeFile(path: string, bytes: Uint8Array): Promise<void> { log.push("write " + path); files.set(path, bytes); }
export async function removeFile(path: string): Promise<void> { log.push("rm " + path); files.delete(path); }
export async function listRecovery(): Promise<string[]> {
  return [...files.keys()].filter((k) => k.startsWith("/rec/")).map((k) => k.slice("/rec/".length));
}
export async function readFile(ref: { path: string | null }): Promise<Uint8Array> {
  const b = ref.path === null ? undefined : files.get(ref.path);
  if (!b) throw new Error("not found: " + ref.path);
  return b;
}

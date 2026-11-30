/**
 * Auto-update: checks GitHub for a newer build shortly after launch (and
 * hourly) and downloads it in the background, reporting progress so the
 * title bar can show it. Once it's down, the user picks when to restart.
 */
import { isTauri } from "./native";

const HOUR = 60 * 60 * 1000;

export async function appVersion(): Promise<string> {
  if (!isTauri) return "dev";
  const { getVersion } = await import("@tauri-apps/api/app");
  return getVersion();
}

export type CheckResult = "found" | "none" | "error";

export interface UpdateEvents {
  /** A newer version exists and its download has started. */
  found(version: string): void;
  /** Download progress, 0–1, or null when the size isn't known. */
  progress(fraction: number | null): void;
  /** Downloaded and ready. `install` puts it in place and restarts Bento. */
  ready(version: string, notes: string, install: () => Promise<void>): void;
  /** The download broke off (the hourly check will try again). */
  failed(): void;
}

export function initUpdater(on: UpdateEvents): { checkNow(): Promise<CheckResult> } {
  let found = false;
  let running: Promise<CheckResult> | null = null;
  const run = (): Promise<CheckResult> => {
    if (!isTauri) return Promise.resolve("none");
    if (found) return Promise.resolve("found");
    if (running) return running;
    running = (async (): Promise<CheckResult> => {
      let downloading = false;
      try {
        const { check } = await import("@tauri-apps/plugin-updater");
        const update = await check();
        if (!update) return "none";
        downloading = true;
        on.found(update.version);
        let total = 0, got = 0, last = 0;
        await update.download((e) => {
          if (e.event === "Started") { total = e.data.contentLength ?? 0; on.progress(total ? 0 : null); }
          else if (e.event === "Progress") {
            got += e.data.chunkLength;
            // Don't flood the UI: report every 1% or so.
            const f = total ? Math.min(1, got / total) : null;
            if (f === null || f - last >= 0.01) { last = f ?? 0; on.progress(f); }
          }
          else if (e.event === "Finished") on.progress(1);
        });
        found = true;
        on.ready(update.version, update.body ?? "", async () => {
          await update.install();
          // Windows' installer closes and reopens Bento by itself; on a Mac
          // the new version is in place but this copy is still running.
          const { invoke } = await import("@tauri-apps/api/core");
          await invoke("restart_app");
        });
        return "found";
      } catch (e) {
        // Offline, GitHub hiccup, etc. — the hourly check will try again.
        console.warn("Update check failed", e);
        if (downloading) on.failed();
        return "error";
      } finally {
        running = null;
      }
    })();
    return running;
  };
  if (isTauri) {
    setTimeout(run, 4000);
    setInterval(run, HOUR);
  }
  return { checkNow: run };
}

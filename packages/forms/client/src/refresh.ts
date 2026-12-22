// Automatic re-read cadence for the forms client. The local sidecar is
// the only source, so a tick is a loopback read, never the internet.

/** Re-read interval while the page stays open (owner preference: 60 s). */
export const AUTO_REFRESH_MS = 60_000;

/**
 * A periodic tick re-reads only while the tab is visible. A hidden tab
 * waits for the visibilitychange/focus bump instead of polling in the
 * background.
 */
export function shouldRefreshOnTick(visibility: string): boolean {
  return visibility === "visible";
}

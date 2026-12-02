/**
 * Refresh a list on its own, every few seconds, instead of a Refresh button.
 * A tick is skipped while the browser tab is hidden, and while the previous
 * refresh is still waiting for its answer, so a slow SCO never piles requests
 * up. Stops with the component (DestroyRef).
 */
import { DestroyRef } from '@angular/core';

/** How often the Test tab's issues and the Runs tab's runs refresh. */
export const LIST_REFRESH_MS = 5000;

export function autoRefresh(destroyRef: DestroyRef, refresh: () => Promise<unknown>, everyMs = LIST_REFRESH_MS): void {
  let inFlight = false;
  const timer = setInterval(() => {
    if (inFlight || (typeof document !== 'undefined' && document.hidden)) return;
    inFlight = true;
    void refresh().finally(() => (inFlight = false));
  }, everyMs);
  destroyRef.onDestroy(() => clearInterval(timer));
}

/**
 * Drag-to-resize for the editor's node detail column, like the chat panel's
 * dock: a grab strip on its left edge (pointer capture), arrow keys when the
 * strip has focus, double-click to go back to the default. The width is kept
 * between a minimum and a share of the window, and remembered across visits.
 */
export const INSPECTOR_DEFAULT_WIDTH = 400;
export const INSPECTOR_MIN_WIDTH = 300;
/** At most this share of the window, so the canvas always keeps room. */
export const INSPECTOR_MAX_SHARE = 0.6;
export const INSPECTOR_KEY_STEP = 24;
const STORAGE_KEY = 'sco-workbench.bp.inspectorWidth';

export function clampInspectorWidth(width: number, windowWidth: number): number {
  const max = Math.max(INSPECTOR_MIN_WIDTH, Math.floor(windowWidth * INSPECTOR_MAX_SHARE));
  return Math.round(Math.min(max, Math.max(INSPECTOR_MIN_WIDTH, width)));
}

/** The width before the user chose one (narrower on small windows). */
export function defaultInspectorWidth(windowWidth: number): number {
  return clampInspectorWidth(windowWidth <= 1100 ? 340 : INSPECTOR_DEFAULT_WIDTH, windowWidth);
}

export function loadInspectorWidth(windowWidth: number, storage: Pick<Storage, 'getItem'> | null = safeStorage()): number {
  const saved = Number(storage?.getItem(STORAGE_KEY));
  return Number.isFinite(saved) && saved > 0 ? clampInspectorWidth(saved, windowWidth) : defaultInspectorWidth(windowWidth);
}

export function saveInspectorWidth(width: number, storage: Pick<Storage, 'setItem'> | null = safeStorage()): void {
  try {
    storage?.setItem(STORAGE_KEY, String(width));
  } catch {
    // Storage full or blocked: the width just is not remembered.
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

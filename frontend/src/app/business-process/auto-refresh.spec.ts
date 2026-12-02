import { DestroyRef } from '@angular/core';
import { autoRefresh } from './auto-refresh';

function destroyRef() {
  const callbacks: (() => void)[] = [];
  const ref = { onDestroy: (cb: () => void) => (callbacks.push(cb), () => undefined) } as unknown as DestroyRef;
  return { ref, destroy: () => callbacks.forEach((cb) => cb()) };
}

describe('autoRefresh', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('refreshes every interval, never twice at once, and stops with the component', async () => {
    const d = destroyRef();
    let finish: () => void = () => undefined;
    const refresh = vi.fn(() => new Promise<void>((r) => (finish = r)));
    autoRefresh(d.ref, refresh, 1000);
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(refresh).toHaveBeenCalledTimes(1);
    // Still waiting for the first answer: the next tick is skipped.
    vi.advanceTimersByTime(1000);
    expect(refresh).toHaveBeenCalledTimes(1);
    finish();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
    finish();
    d.destroy();
    vi.advanceTimersByTime(5000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('skips ticks while the browser tab is hidden', () => {
    const d = destroyRef();
    const refresh = vi.fn(() => Promise.resolve());
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    autoRefresh(d.ref, refresh, 1000);
    vi.advanceTimersByTime(3000);
    expect(refresh).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    vi.advanceTimersByTime(1000);
    expect(refresh).toHaveBeenCalledTimes(1);
    d.destroy();
    hidden.mockRestore();
  });
});

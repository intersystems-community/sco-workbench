import { of, Subject, throwError, type Observable } from 'rxjs';
import type { LiveAnalysis } from '../../services/analysis.models';
import { liveOf } from './run-trace.fixtures';
import {
  AnalysisPoller,
  POLL_BACKOFF_AFTER_MS,
  POLL_FAST_MS,
  POLL_SLOW_MS,
  POLL_STOP_AFTER_MS,
  nextPollDelay,
  type PollerCallbacks,
} from './analysis-poller';

function callbacks() {
  return {
    onLive: vi.fn<PollerCallbacks['onLive']>(),
    onError: vi.fn<PollerCallbacks['onError']>(),
    onTerminal: vi.fn<PollerCallbacks['onTerminal']>(),
    onTimedOut: vi.fn<PollerCallbacks['onTimedOut']>(),
  };
}

describe('nextPollDelay', () => {
  it('polls every 2 s for the first 3 minutes, then every 10 s', () => {
    expect(nextPollDelay(0)).toBe(POLL_FAST_MS);
    expect(nextPollDelay(POLL_BACKOFF_AFTER_MS - 1)).toBe(POLL_FAST_MS);
    expect(nextPollDelay(POLL_BACKOFF_AFTER_MS)).toBe(POLL_SLOW_MS);
  });

  it('never schedules past 15 minutes, and stops at 15 minutes', () => {
    expect(nextPollDelay(POLL_STOP_AFTER_MS - 3_000)).toBe(3_000);
    expect(nextPollDelay(POLL_STOP_AFTER_MS)).toBeNull();
    expect(nextPollDelay(POLL_STOP_AFTER_MS + 1)).toBeNull();
  });
});

describe('AnalysisPoller (fake timers)', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-10-16T08:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  it('reads at once, then every 2 s, backing off to 10 s after 3 minutes', () => {
    const fetch = vi.fn(() => of(liveOf()));
    const cb = callbacks();
    new AnalysisPoller(fetch, cb).start();
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(POLL_FAST_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(POLL_FAST_MS - 1);
    expect(fetch).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(fetch).toHaveBeenCalledTimes(3);

    // First 3 minutes: 1 immediate + 90 fast polls.
    vi.advanceTimersByTime(POLL_BACKOFF_AFTER_MS - 2 * POLL_FAST_MS);
    expect(fetch).toHaveBeenCalledTimes(91);
    vi.advanceTimersByTime(POLL_FAST_MS);
    expect(fetch).toHaveBeenCalledTimes(91); // backed off: next poll is 10 s away
    vi.advanceTimersByTime(POLL_SLOW_MS - POLL_FAST_MS);
    expect(fetch).toHaveBeenCalledTimes(92);
  });

  it('stops after 15 minutes and reports "still running"', () => {
    const fetch = vi.fn(() => of(liveOf()));
    const cb = callbacks();
    const poller = new AnalysisPoller(fetch, cb);
    poller.start();

    vi.advanceTimersByTime(POLL_STOP_AFTER_MS);
    const calls = fetch.mock.calls.length;
    // 1 + 90 fast + 72 slow (12 min / 10 s); the 72nd lands exactly on 15:00.
    expect(calls).toBe(1 + 90 + 72);
    expect(cb.onTimedOut).toHaveBeenCalledTimes(1);
    expect(poller.active).toBe(false);

    vi.advanceTimersByTime(60 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(calls);
    expect(cb.onTerminal).not.toHaveBeenCalled();
  });

  it('stops as soon as the analysis is terminal, and reports it once', () => {
    let n = 0;
    const fetch = vi.fn(() => of(++n < 3 ? liveOf() : liveOf({ stage: 'completed', terminal: true })));
    const cb = callbacks();
    new AnalysisPoller(fetch, cb).start();
    vi.advanceTimersByTime(10 * POLL_FAST_MS);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(cb.onLive).toHaveBeenCalledTimes(3);
    expect(cb.onTerminal).toHaveBeenCalledTimes(1);
    expect(cb.onTimedOut).not.toHaveBeenCalled();
  });

  it('keeps polling through transient errors', () => {
    let n = 0;
    const fetch = vi.fn((): Observable<LiveAnalysis> =>
      ++n === 2 ? throwError(() => ({ status: 503 })) : of(liveOf()),
    );
    const cb = callbacks();
    new AnalysisPoller(fetch, cb).start();
    vi.advanceTimersByTime(3 * POLL_FAST_MS);
    expect(cb.onError).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('never overlaps requests: the next poll waits for the slow response', () => {
    const pending = new Subject<LiveAnalysis>();
    const fetch = vi.fn(() => pending.asObservable());
    new AnalysisPoller(fetch, callbacks()).start();
    vi.advanceTimersByTime(30_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    pending.next(liveOf());
    vi.advanceTimersByTime(POLL_FAST_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('stop() cancels the timer and the request in flight (no leaks)', () => {
    const pending = new Subject<LiveAnalysis>();
    const fetch = vi.fn(() => pending.asObservable());
    const cb = callbacks();
    const poller = new AnalysisPoller(fetch, cb);
    poller.start();
    poller.stop();
    expect(pending.observed).toBe(false);
    pending.next(liveOf({ terminal: true, stage: 'completed' }));
    vi.advanceTimersByTime(POLL_STOP_AFTER_MS * 2);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cb.onLive).not.toHaveBeenCalled();
    expect(cb.onTimedOut).not.toHaveBeenCalled();
    poller.stop(); // idempotent
  });

  it('start() again restarts the 15-minute budget', () => {
    const fetch = vi.fn(() => of(liveOf()));
    const cb = callbacks();
    const poller = new AnalysisPoller(fetch, cb);
    poller.start();
    vi.advanceTimersByTime(POLL_STOP_AFTER_MS - 60_000);
    poller.start();
    vi.advanceTimersByTime(POLL_STOP_AFTER_MS - 1);
    expect(cb.onTimedOut).not.toHaveBeenCalled();
    expect(poller.active).toBe(true);
    vi.advanceTimersByTime(1);
    expect(cb.onTimedOut).toHaveBeenCalledTimes(1);
  });
});

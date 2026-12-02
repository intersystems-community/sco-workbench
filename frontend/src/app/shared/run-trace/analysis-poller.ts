import type { Observable, Subscription } from 'rxjs';
import type { LiveAnalysis } from '../../services/analysis.models';

/**
 * Polling schedule for a running analysis (design §13.3), shared by the Issue
 * Management analysis card and the Business Process Test tab: every 2 s, backing off
 * to every 10 s after 3 minutes, and giving up after 15 minutes — the run is then
 * shown as "still running in SCO". A request is never sent while the previous
 * one is in flight: the next poll is scheduled only once a response arrives.
 *
 * A run waiting for a person (stage awaiting) may wait for hours: it is polled every
 * 5 s with no time limit — a decision made in the workflow inbox shows soon — and once
 * the person decided the 15 minutes start again.
 */
export const POLL_FAST_MS = 2_000;
export const POLL_SLOW_MS = 10_000;
/** While a run waits for a person's decision. */
export const POLL_AWAITING_MS = 5_000;
export const POLL_BACKOFF_AFTER_MS = 3 * 60_000;
export const POLL_STOP_AFTER_MS = 15 * 60_000;

/** Delay before the next poll, `elapsed` ms after polling started; null = stop. */
export function nextPollDelay(elapsed: number): number | null {
  const remaining = POLL_STOP_AFTER_MS - elapsed;
  if (remaining <= 0) return null;
  const delay = elapsed >= POLL_BACKOFF_AFTER_MS ? POLL_SLOW_MS : POLL_FAST_MS;
  return Math.min(delay, remaining);
}

export interface PollerCallbacks {
  /** Every successful read, terminal or not. */
  onLive(live: LiveAnalysis): void;
  /** A failed read; polling carries on (the next read may well succeed). */
  onError(err: unknown): void;
  /** The analysis reached a terminal stage; polling has stopped. */
  onTerminal(live: LiveAnalysis): void;
  /** 15 minutes passed without a terminal stage; polling has stopped. */
  onTimedOut(): void;
}

export class AnalysisPoller {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private request: Subscription | null = null;
  private startedAt = 0;
  private running = false;
  private awaiting = false;

  constructor(
    private readonly fetch: () => Observable<LiveAnalysis>,
    private readonly callbacks: PollerCallbacks,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get active(): boolean {
    return this.running;
  }

  /** (Re)start the 15-minute budget and read immediately. */
  start(): void {
    this.stop();
    this.running = true;
    this.awaiting = false;
    this.startedAt = this.now();
    this.poll();
  }

  /** Cancel the pending timer and any request in flight. Safe to call twice. */
  stop(): void {
    this.running = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.request?.unsubscribe();
    this.request = null;
  }

  private poll(): void {
    this.timer = null;
    this.request = this.fetch().subscribe({
      next: (live) => {
        if (!this.running) return;
        const wasAwaiting = this.awaiting;
        this.awaiting = live.stage === 'awaiting';
        // Decided: the rest of the run gets the full budget again.
        if (wasAwaiting && !this.awaiting) this.startedAt = this.now();
        this.callbacks.onLive(live);
        if (live.terminal) {
          this.stop();
          this.callbacks.onTerminal(live);
          return;
        }
        this.scheduleNext();
      },
      error: (err: unknown) => {
        if (!this.running) return;
        this.callbacks.onError(err);
        this.scheduleNext();
      },
    });
  }

  private scheduleNext(): void {
    if (!this.running || this.timer !== null) return;
    if (this.awaiting) {
      this.timer = setTimeout(() => this.poll(), POLL_AWAITING_MS);
      return;
    }
    const delay = nextPollDelay(this.now() - this.startedAt);
    if (delay === null) {
      this.stop();
      this.callbacks.onTimedOut();
      return;
    }
    this.timer = setTimeout(() => this.poll(), delay);
  }
}

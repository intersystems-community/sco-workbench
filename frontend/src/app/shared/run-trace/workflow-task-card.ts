/**
 * The decision a waiting run needs (design 2026-11-02 §5.3): what to decide, and one
 * button per option. Inputs only — the host sends the choice (the Test tab and Issue
 * Management each have their own endpoint) and passes back busy / error.
 */
import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import type { WorkflowTask } from '../../services/analysis.models';
import { elapsedMs, formatDuration } from './time-format';
import { NodeNamePipe } from '../../business-process/node-name';
import { WORKFLOW_DOCS } from '../../business-process/workflow-docs';

@Component({
  selector: 'app-workflow-task-card',
  standalone: true,
  imports: [NodeNamePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // inspector.css: the ⓘ and its help card, as in the node details.
  styleUrls: ['../../business-process/editor/inspector.css'],
  styles: `
    :host { display: block; }
    .wt {
      border: 1px solid #bbdefb; background: #f5faff; border-radius: 10px; padding: 12px 14px; margin: 0 0 12px;
      display: flex; flex-direction: column; gap: 8px;
    }
    .wt-head { display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 700; color: #0d47a1; text-transform: uppercase; letter-spacing: 0.04em; }
    .wt-head { position: relative; }
    .wt-head > svg { width: 15px; height: 15px; }
    /* The help card opens from the header: plain text, not its capitals. */
    .wt-head .ni-card { text-transform: none; letter-spacing: normal; font-weight: 400; color: #fff; }
    .wt-head .ni-card__title { font-weight: 600; }
    .wt-since { margin-left: auto; font-weight: 500; text-transform: none; letter-spacing: 0; color: #6b7785; }
    .wt-text { margin: 0; font-size: 14px; color: #1d1d1f; }
    .wt-options { display: flex; flex-wrap: wrap; gap: 8px; }
    .wt-option {
      display: inline-flex; align-items: center; gap: 8px; padding: 6px 12px; border-radius: 8px; cursor: pointer;
      border: 1px solid #90caf9; background: #fff; color: #0d2a4f; font: inherit; font-size: 13px;
    }
    .wt-option:hover:not(:disabled) { background: #e3f2fd; border-color: #1565c0; }
    .wt-option:focus-visible { outline: 2px solid #1565c0; outline-offset: 2px; }
    .wt-option:disabled { cursor: default; opacity: 0.6; }
    .wt-key { font-weight: 700; color: #1565c0; }
    .wt-note { margin: 0; font-size: 12px; color: #6b7785; }
    .wt-error { margin: 0; font-size: 12.5px; color: #c62828; }
  `,
  template: `
    <section class="wt" role="region" aria-label="Decision needed" data-testid="workflow-task">
      <div class="wt-head">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="7" r="4"/><path d="M5.5 21a6.5 6.5 0 0 1 13 0"/></svg>
        Needs your decision · {{ task().nodeId | nodeName }}
        <span class="ni-tip" tabindex="0" aria-describedby="wt-help" data-testid="workflow-task-help">
          <svg class="ni-info" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
          <span class="ni-tip__text ni-tip__text--card ni-card" role="tooltip" id="wt-help" data-testid="workflow-task-help-text">
            <span class="ni-card__title">Who decides</span>
            <ul class="ni-card__list">
              <li>The task goes to everyone in the {{ task().role }} role.</li>
              <li>The first person to choose an option decides it, here or in their <a [href]="inboxDocs" target="_blank" rel="noopener noreferrer">workflow inbox</a>.</li>
              <li>The run then continues down the option chosen.</li>
            </ul>
          </span>
        </span>
        @if (waited(); as w) { <span class="wt-since">waiting {{ w }}</span> }
      </div>
      <p class="wt-text" data-testid="workflow-task-text">{{ task().text }}</p>
      <div class="wt-options" role="group" aria-label="Options">
        @for (o of task().options; track o.key) {
          <button type="button" class="wt-option" [attr.data-option]="o.key" [disabled]="busy() || readonly()" (click)="choose.emit(o.key)">
            <span class="wt-key">{{ o.key }}</span><span>{{ o.text }}</span>
          </button>
        }
      </div>
      @if (busy()) {
        <p class="wt-note" aria-live="polite">Sending your choice to SCO…</p>
      } @else if (error()) {
        <p class="wt-error" role="alert" data-testid="workflow-task-error">{{ error() }}</p>
      }
    </section>
  `,
})
export class WorkflowTaskCardComponent {
  readonly task = input.required<WorkflowTask>();
  readonly serverNow = input<string | null>(null);
  readonly busy = input(false);
  readonly error = input<string | null>(null);
  /** The options are shown but cannot be chosen (no endpoint here). */
  readonly readonly = input(false);
  readonly choose = output<string>();
  readonly inboxDocs = WORKFLOW_DOCS.inbox;

  readonly waited = computed(() => {
    const ms = elapsedMs(this.task().since, this.serverNow() ?? '');
    return ms === null ? null : formatDuration(ms);
  });
}

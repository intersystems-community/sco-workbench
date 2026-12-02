import { ChangeDetectionStrategy, Component, computed, input, output, signal, type OnInit } from '@angular/core';
import { CLOSE_COMMENT_MAX } from '../services/analysis.models';
import { closeCommentError } from './analysis-state';

/**
 * Close-issue confirmation with an EDITABLE comment. The shared ConfirmDialog only
 * takes a message string, so this is its sibling: same look (it reuses the shared
 * dialog's stylesheet), plus a textarea whose text becomes SCO's resolutionNote.
 *
 * The length limit is enforced here (counter + disabled submit) rather than with a
 * `maxlength` attribute, so a pasted over-long note is visible and fixable instead
 * of being silently cut.
 */
@Component({
  selector: 'app-close-issue-dialog',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[attr.title]': 'null' },
  template: `
    <div class="cd-backdrop" (click)="cancel()">
      <div class="cd-modal ci-modal" (click)="$event.stopPropagation()" role="dialog" aria-modal="true"
           aria-labelledby="ci-title">
        <h3 class="cd-title" id="ci-title">Close issue</h3>
        <p class="cd-message ci-message">
          SCO marks the issue closed and keeps this comment as its resolution note.
        </p>
        <label class="ci-label" for="ci-comment">Comment</label>
        <textarea id="ci-comment" class="ci-textarea" rows="4" [value]="comment()"
                  [disabled]="busy()" (input)="onInput($event)" autofocus></textarea>
        <div class="ci-meta">
          <span class="ci-error" role="alert">{{ error() ?? (touched() ? validation() : null) }}</span>
          <span class="ci-counter" [class.ci-counter--over]="comment().length > max">
            {{ comment().length }} / {{ max }}
          </span>
        </div>
        <div class="cd-actions">
          <button type="button" class="cd-btn cd-btn--ghost" (click)="cancel()" [disabled]="busy()">Cancel</button>
          <button type="button" class="cd-btn cd-btn--primary ci-submit" (click)="submit()"
                  [disabled]="!!validation() || busy()">
            {{ busy() ? 'Closing…' : 'Close issue' }}
          </button>
        </div>
      </div>
    </div>
  `,
  styleUrls: ['../shared/confirm-dialog.css', './close-issue-dialog.css'],
})
export class CloseIssueDialogComponent implements OnInit {
  /** The comment the dialog opens with ("Accepted recommendation: …"). */
  readonly initialComment = input('');
  /** True while the close request is in flight. */
  readonly busy = input(false);
  /** The backend's reason when SCO refused to close the issue. */
  readonly error = input<string | null>(null);

  readonly submitted = output<string>();
  readonly cancelled = output<void>();

  readonly max = CLOSE_COMMENT_MAX;
  readonly comment = signal('');
  /** Hide the "enter a comment" hint until the user has edited the text. */
  readonly touched = signal(false);
  readonly validation = computed(() => closeCommentError(this.comment()));

  ngOnInit(): void {
    this.comment.set(this.initialComment());
    this.touched.set(this.initialComment().length > 0);
  }

  onInput(event: Event): void {
    this.comment.set((event.target as HTMLTextAreaElement).value);
    this.touched.set(true);
  }

  submit(): void {
    if (this.validation() || this.busy()) return;
    this.submitted.emit(this.comment().trim());
  }

  cancel(): void {
    if (this.busy()) return;
    this.cancelled.emit();
  }
}

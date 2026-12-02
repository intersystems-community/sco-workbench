import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { PageHeaderComponent } from '../shared/page-header';
import { BUILT_IN_EXAMPLES, TUTORIAL, type BuiltInKey } from './process-intro.content';

/**
 * The Business Processes intro, shown in the detail panel until a process is
 * opened: what business processes are for, how to use the page (starting with
 * the built-in examples, each linking to its read-only business process) and
 * the step-by-step tutorial.
 */
@Component({
  selector: 'app-process-intro',
  standalone: true,
  imports: [PageHeaderComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './process-intro.html',
  styleUrl: './process-intro.css',
})
export class ProcessIntroComponent {
  readonly examples = BUILT_IN_EXAMPLES;
  readonly tutorial = TUTORIAL;
  /** The built-in process being opened, if any. */
  readonly opening = input<BuiltInKey | null>(null);
  /** Open a built-in process (the page creates it the first time). */
  readonly openExample = output<BuiltInKey>();
}

/**
 * Create / Update (design §12.4–12.5): save if needed, compute the deploy plan,
 * show it, then either hand the case to the assistant (nodes to resolve) or
 * deploy directly with the approved planHash. A 409 from deploy carries the
 * recomputed plan, which replaces the one on screen for a fresh review.
 */
import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ProcessService } from '../../services/process.service';
import type { DeployPlan, DeployResult } from '../../services/process.models';
import { errorDetail, errorMessage, errorStatus } from '../process-errors';
import { ProcessEditorStore } from './process-editor.store';

export interface DeployOptions {
  overrideDrift: boolean;
  /** The user's answer when the plan lists dependencies (a rename or a type change); absent otherwise. */
  updateDependencies?: boolean;
}

export const PLAN_CHANGED_NOTICE =
  'Something changed in SCO or in the draft since you reviewed the plan. Review the new plan before deploying.';

@Injectable()
export class DeployFlow {
  private readonly api = inject(ProcessService);
  private readonly store = inject(ProcessEditorStore);

  readonly open = signal(false);
  readonly plan = signal<DeployPlan | null>(null);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly notice = signal<string | null>(null);
  readonly result = signal<DeployResult | null>(null);

  /** Save unsaved edits, then fetch and show the plan. */
  async start(): Promise<boolean> {
    if (this.store.dirty() || this.store.isNew()) {
      const saved = await this.store.save();
      if (!saved) return false;
    }
    const id = this.store.caseId();
    if (!id) return false;
    this.reset();
    this.open.set(true);
    this.busy.set(true);
    try {
      const res = await firstValueFrom(this.api.plan(id));
      this.plan.set(res.plan);
      return true;
    } catch (err) {
      this.error.set(errorMessage(err, 'Could not compute the deploy plan.'));
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  async deploy(opts: DeployOptions): Promise<boolean> {
    const id = this.store.caseId();
    const plan = this.plan();
    if (!id || !plan) return false;
    this.busy.set(true);
    this.error.set(null);
    this.notice.set(null);
    try {
      const res = await firstValueFrom(
        this.api.deploy(id, {
          planHash: plan.planHash,
          ...(opts.overrideDrift ? { overrideDrift: true } : {}),
          ...(opts.updateDependencies !== undefined ? { updateDependencies: opts.updateDependencies } : {}),
        }),
      );
      this.result.set(res);
      if (!res.ok) this.error.set(res.error ?? 'The deploy failed. SCO keeps running the previous revision, if any.');
      await this.store.reload('merge');
      return res.ok;
    } catch (err) {
      const fresh = errorStatus(err) === 409 ? errorDetail<DeployPlan>(err, 'plan') : null;
      if (fresh) {
        this.plan.set(fresh);
        this.notice.set(PLAN_CHANGED_NOTICE);
      } else {
        this.error.set(errorMessage(err, 'Could not deploy the process.'));
      }
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  close(): void {
    this.open.set(false);
    this.reset();
  }

  private reset(): void {
    this.plan.set(null);
    this.error.set(null);
    this.notice.set(null);
    this.result.set(null);
  }
}

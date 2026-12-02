/**
 * The deploy plan dialog (design §12.4 mock-up): mode and revisions, changes,
 * heads-up warnings (open issues keep their current
 * recommendation until their analysis is run again), blockers (drift can be explicitly overwritten), the KPIs and
 * open issues a rename or a type change affects — the user must choose whether
 * the deploy updates them — and either "Resolve with the Workbench Bot" (nodes still
 * need resolving) or "Deploy vN". Last, what will happen in SCO: its steps behind an ⓘ.
 * After a deploy it shows each executor step's outcome. Presentational.
 */
import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { hasDependencies, type DeployPlan, type DeployResult } from '../../services/process.models';
import { formatMs } from '../process-state';
import { NodeNamePipe, WithNodeNamesPipe } from '../node-name';
import { RESOLVE_REASON_LABELS } from '../process-prompt';
import type { DeployOptions } from './deploy-flow';

/** The plan's system-class upgrade, when SCO's classes are older than this Workbench. */
/** SCO's documentation: setting up the SCO AI Assistant's credentials. */
export const AI_CREDENTIALS_DOC =
  'https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls?KEY=SCAPI_assistant#SCAPI_assistant_credentials';
/** SCO's documentation: installing and setting up the SCO AI Assistant package. */
export const AI_SETUP_DOC = 'https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls?KEY=SCASST_setup';

/** The SCO Community Edition's setup, which includes the SCO AI Assistant package. */
export const COMMUNITY_EDITION_URL = 'https://github.com/intersystems-community/sco-community-setup-example';

interface DocLink {
  /** The words in the message that link. */
  text: string;
  href: string;
  /** Shown after the message instead, when those words are not in it (null: nothing). */
  fallback: string | null;
}

/**
 * The two SCO AI Assistant blockers, each with its own fix: not installed (install the package —
 * the SCO Community Edition already has it) and installed without credentials (add them).
 */
const AI_LINKS: Record<string, DocLink[]> = {
  AI_NOT_INSTALLED: [
    { text: 'Install the SCO AI Assistant package', href: AI_SETUP_DOC, fallback: 'How to install the SCO AI Assistant' },
    { text: 'SCO Community Edition', href: COMMUNITY_EDITION_URL, fallback: null },
  ],
  AI_NOT_CONFIGURED: [{ text: 'Azure OpenAI credentials', href: AI_CREDENTIALS_DOC, fallback: 'How to set up its credentials' }],
};

/** A piece of a blocker's text: plain, or a link to SCO's documentation. */
export interface BlockerPart {
  text: string;
  href: string | null;
}

/** A blocker's text in pieces, so an SCO AI Assistant blocker links its fix (and where to get SCO with it). */
export function blockerParts(b: { code: string; detail: string }): BlockerPart[] {
  const links = AI_LINKS[b.code] ?? [];
  const found = links
    .map((l) => ({ l, at: b.detail.indexOf(l.text) }))
    .filter((x) => x.at >= 0)
    .sort((x, y) => x.at - y.at);
  const parts: BlockerPart[] = [];
  let from = 0;
  for (const { l, at } of found) {
    if (at < from) continue; // overlapping words: the earlier link wins
    if (at > from) parts.push({ text: b.detail.slice(from, at), href: null });
    parts.push({ text: l.text, href: l.href });
    from = at + l.text.length;
  }
  if (from < b.detail.length) parts.push({ text: b.detail.slice(from), href: null });
  for (const l of links) {
    if (l.fallback && !found.some((x) => x.l === l)) parts.push({ text: ' ', href: null }, { text: l.fallback, href: l.href });
  }
  return parts;
}

export function upgradeOf(plan: DeployPlan): Extract<DeployPlan['actions'][number], { op: 'upgradeSystemClasses' }> | null {
  return (plan.actions.find((a) => a.op === 'upgradeSystemClasses') as Extract<DeployPlan['actions'][number], { op: 'upgradeSystemClasses' }> | undefined) ?? null;
}

/** Nothing in the process changed, but SCO's Workbench classes need installing, updating or upgrading. */
export function systemOnly(plan: DeployPlan): boolean {
  return plan.mode === 'noop' && plan.actions.length > 0;
}

/** Nothing in the process changed, and SCO's only step is setting up its workflow tasks (the role's members). */
export function workflowOnly(plan: DeployPlan): boolean {
  return systemOnly(plan) && plan.actions.every((a) => a.op === 'ensureWorkflow');
}

export function planTitle(plan: DeployPlan, itemName: string): string {
  const up = upgradeOf(plan);
  if (workflowOnly(plan)) return `Set up human decisions for ${itemName}`;
  if (plan.mode === 'noop' && up) return `Upgrade the SCO Workbench system classes · v${up.from ?? '?'} → v${up.to}`;
  if (systemOnly(plan)) return 'Update the SCO Workbench support classes';
  switch (plan.mode) {
    case 'create':
      return `Create ${itemName} · v${plan.targetRev}`;
    case 'update':
      return `Update ${itemName} · v${plan.currentRev ?? '?'} → v${plan.targetRev}`;
    case 'repair':
      return `Repair ${itemName} · redeploy v${plan.currentRev ?? plan.targetRev}`;
    case 'noop':
      return `${itemName} is already up to date`;
  }
}

const STEP_ICONS: Record<string, string> = { ok: '✓', failed: '✕', skipped: '–', 'rolled-back': '↺' };

@Component({
  selector: 'app-plan-dialog',
  standalone: true,
  imports: [NodeNamePipe, WithNodeNamesPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './plan-dialog.html',
  // inspector.css: the ⓘ and its help card, as in the node details.
  styleUrls: ['../bp-common.css', './inspector.css', './plan-dialog.css'],
  host: { '(document:keydown.escape)': 'onEscape()' },
})
export class PlanDialogComponent {
  readonly plan = input<DeployPlan | null>(null);
  readonly itemName = input('');
  readonly nodeTexts = input<Record<string, string>>({});
  readonly busy = input(false);
  readonly error = input<string | null>(null);
  readonly notice = input<string | null>(null);
  readonly result = input<DeployResult | null>(null);

  readonly cancelled = output<void>();
  readonly deploy = output<DeployOptions>();
  readonly resolve = output<void>();

  /** The user's answer about the dependencies; null until they choose. */
  readonly dependencyChoice = signal<'update' | 'leave' | null>(null);
  /** What will happen in SCO: its steps show when the user asks (the ⓘ next to the title). */
  readonly actionsOpen = signal(false);
  /** Codes of overridable blockers the user chose to overwrite. */
  readonly overrides = signal<ReadonlySet<string>>(new Set());

  readonly title = computed(() => {
    const p = this.plan();
    return p ? planTitle(p, this.itemName()) : 'Deploy plan';
  });
  readonly needsResolve = computed(() => (this.plan()?.resolve.length ?? 0) > 0);
  /** New SQL is needed, and the SCO AI Assistant that writes it is not installed, or has no credentials. */
  readonly aiProblem = computed<'not-installed' | 'not-configured' | null>(() => {
    const codes = new Set(this.plan()?.blockers.map((b) => b.code) ?? []);
    return codes.has('AI_NOT_INSTALLED') ? 'not-installed' : codes.has('AI_NOT_CONFIGURED') ? 'not-configured' : null;
  });
  readonly aiMissing = computed(() => this.aiProblem() !== null);
  /** The disabled Resolve button's hint: which of the two it is. */
  readonly aiMissingHint = computed(() =>
    this.aiProblem() === 'not-installed'
      ? 'The SCO AI Assistant is not installed in SCO: it writes the SQL these nodes need'
      : this.aiProblem() === 'not-configured'
        ? 'The SCO AI Assistant has no Azure OpenAI credentials: it writes the SQL these nodes need'
        : null,
  );
  readonly hardBlockers = computed(() => this.plan()?.blockers.filter((b) => !b.overridable) ?? []);
  /**
   * What the user must fix: not "needs resolving" — the nodes are listed above, and Resolve with
   * the assistant does it (it tests what only needs a test), as for a new process.
   */
  readonly shownBlockers = computed(() => this.plan()?.blockers.filter((b) => b.code !== 'NEEDS_RESOLUTION') ?? []);
  readonly blockerParts = blockerParts;
  /** A doc link's test id, by the page it opens. */
  docLinkId(href: string): string {
    return href === AI_SETUP_DOC ? 'ai-setup-doc' : href === COMMUNITY_EDITION_URL ? 'community-edition-link' : 'ai-credentials-doc';
  }
  readonly overridable = computed(() => this.plan()?.blockers.filter((b) => b.overridable) ?? []);
  readonly done = computed(() => this.result()?.ok === true);
  readonly dependencies = computed(() => this.plan()?.dependencies ?? null);
  /** KPIs or open issues depend on the deployed name or type: the deploy needs the user's answer. */
  readonly askDependencies = computed(() => hasDependencies(this.dependencies()));

  /** An unchanged process whose plan only installs, updates or upgrades SCO Workbench classes. */
  readonly upgradeOnly = computed(() => {
    const p = this.plan();
    return !!p && systemOnly(p);
  });
  /** The button for such a plan: a core upgrade, or just the support classes. */
  readonly systemAction = computed(() => {
    const p = this.plan();
    return p && upgradeOf(p) ? 'Upgrade' : p && workflowOnly(p) ? 'Set up' : 'Update support classes';
  });

  readonly canDeploy = computed(() => {
    const p = this.plan();
    if (!p || this.busy() || this.done() || (p.mode === 'noop' && !systemOnly(p)) || this.needsResolve()) return false;
    if (this.hardBlockers().length) return false;
    if (this.askDependencies() && this.dependencyChoice() === null) return false;
    return this.overridable().every((b) => this.overrides().has(b.code));
  });

  readonly formatMs = formatMs;

  reasonLabel(reason: keyof typeof RESOLVE_REASON_LABELS): string {
    return RESOLVE_REASON_LABELS[reason];
  }

  stepIcon(status: string): string {
    return STEP_ICONS[status] ?? '•';
  }

  nodeErrors(): [string, string][] {
    return Object.entries(this.result()?.nodeErrors ?? {});
  }

  toggleOverride(code: string, on: boolean): void {
    const next = new Set(this.overrides());
    if (on) next.add(code);
    else next.delete(code);
    this.overrides.set(next);
  }

  onDeploy(): void {
    if (!this.canDeploy()) return;
    this.deploy.emit({
      overrideDrift: this.overridable().length > 0,
      ...(this.askDependencies() ? { updateDependencies: this.dependencyChoice() === 'update' } : {}),
    });
  }

  onResolve(): void {
    if (!this.busy() && !this.aiMissing()) this.resolve.emit();
  }

  onEscape(): void {
    if (!this.busy()) this.cancelled.emit();
  }
}

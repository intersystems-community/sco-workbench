/**
 * Labels and tones for process states, node statuses and validation badges.
 * Pure, so the list, the canvas and the inspector all say the same thing.
 */
import { formatDuration } from '../shared/run-trace/time-format';
import { formatScoTime } from './sco-time';
import type {
  NodeStatus,
  NodeStatusKind,
  ProcessSummary,
  ValidationIssue,
  ValidationReport,
} from '../services/process.models';

/** ready: the Data Integration page's "Ready to Deploy" chip colours. */
export type Tone = 'neutral' | 'info' | 'ready' | 'ok' | 'warn' | 'error';

/** The hover hint on every edit or delete control of the shipped sample. */
export const BUILT_IN_HINT = 'Read-only SCO built-in sample. Duplicate it to make your own version to play around with.';

export interface Badge {
  label: string;
  tone: Tone;
  title?: string;
  /** Something is in progress: shown as a spinner (label as its accessible name), like Data Integration's. */
  busy?: boolean;
}

export function stateBadge(
  p: Pick<ProcessSummary, 'state' | 'currentRev' | 'lastError'> & Partial<Pick<ProcessSummary, 'decisionCount' | 'unresolvedCount'>>,
): Badge {
  // The version itself is shown next to the title (the version picker), not in the badge.
  const rev = p.currentRev != null ? `v${p.currentRev}` : '';
  switch (p.state) {
    case 'draft':
      // Every decision node tested (the built-in examples ship that way): it only needs deploying.
      if ((p.decisionCount ?? 0) > 0 && p.unresolvedCount === 0) {
        return { label: 'Ready to Deploy', tone: 'ready', title: 'Every decision node is tested. Create deploys it to SCO.' };
      }
      return { label: 'Draft', tone: 'neutral', title: 'Not deployed yet: nothing is in SCO.' };
    case 'deploying':
      return { label: 'Deploying…', tone: 'info', title: 'The approved plan is being applied in SCO.', busy: true };
    case 'deployed':
      return { label: 'Deployed', tone: 'ok', title: `SCO runs ${rev || 'this process'}, and the draft equals it.` };
    case 'modified':
      return { label: 'Modified', tone: 'warn', title: `SCO still runs ${rev || 'the last version'}; the draft has changed since.` };
    case 'missing':
      // The Data Integration page's word and colour for "configured, not running in SCO".
      return {
        label: 'Ready to Deploy',
        tone: 'ready',
        title: `${rev || 'This process'} was deployed, but SCO no longer has it (SCO was reset or restored, or the production was changed), so no issue reaches it. Update deploys it again.`,
      };
    case 'failed':
      return { label: 'Failed', tone: 'error', title: p.lastError ?? 'The last deploy failed.' };
    case 'deleted':
      return { label: 'Deleted', tone: 'neutral' };
  }
}

export const NODE_STATUS_LABELS: Record<NodeStatusKind, string> = {
  // What the user sees: a node is "tested" once its SQL is frozen (the API calls it confirmed).
  confirmed: 'Tested',
  unconfirmed: 'Not tested',
  're-resolve': 'Needs new SQL',
  're-test': 'Re-test',
  're-preview': 'Re-test',
  're-confirm': 'Re-test',
};

/** Why a node has its status, when the backend gives no specific reason. */
const NODE_STATUS_WHY: Record<NodeStatusKind, string> = {
  confirmed: 'Every analysis runs this frozen SQL.',
  unconfirmed: 'It has no tested SQL yet.',
  're-resolve': 'Its SQL no longer fits the tree.',
  're-test': 'Something it relies on changed.',
  're-preview': 'Something it relies on changed.',
  're-confirm': 'Something it relies on changed.',
};

/** What to do about it. */
const NODE_STATUS_TODO: Record<NodeStatusKind, string> = {
  confirmed: '',
  unconfirmed: 'Create / Update works out and tests its SQL with the Workbench Bot.',
  're-resolve': 'Update or Apply feedback works out new SQL with the Workbench Bot.',
  're-test': 'Update tests it again with the Workbench Bot; to check it now, use ▶ Run SQL preview.',
  're-preview': 'Update tests it again with the Workbench Bot; to check it now, use ▶ Run SQL preview.',
  're-confirm': 'Update tests it again with the Workbench Bot; to check it now, use ▶ Run SQL preview.',
};

/** The status tag: its label, and on hover what it means and what to do, in a sentence or two. */
export function nodeStatusBadge(status: NodeStatus | undefined): Badge | null {
  if (!status) return null;
  const tone: Tone = status.status === 'confirmed' ? 'ok' : status.status === 'unconfirmed' ? 'neutral' : 'warn';
  if (status.status === 'confirmed' && status.hasDraft) {
    return {
      label: 'Edited',
      tone: 'warn',
      title: 'Its SQL was changed. Update tests it with the Workbench Bot and deploys it; to check it now, use ▶ Run SQL preview. Until then every analysis runs the SQL in use.',
    };
  }
  if (status.noData && status.status === 'confirmed') {
    return { label: 'Tested · no data', tone: 'warn', title: 'Tested while there were no records, so no real answer was shown. Once there are records, Update tests it again with the Workbench Bot; to check it now, use ▶ Run SQL preview.' };
  }
  const draft = status.hasDraft && status.status !== 'confirmed';
  const why = sentence(status.reason ?? NODE_STATUS_WHY[status.status]);
  // A draft waiting (generated or edited SQL): Update tests it with the Workbench Bot.
  const todo = draft ? 'New SQL is waiting: Update tests it with the Workbench Bot; to check it now, use ▶ Run SQL preview.' : NODE_STATUS_TODO[status.status];
  return { label: `${NODE_STATUS_LABELS[status.status]}${draft ? ' · draft' : ''}`, tone, title: [why, todo].filter(Boolean).join(' ') };
}

/** One sentence: trimmed, ending with a full stop. */
function sentence(text: string): string {
  const t = text.trim();
  return !t || /[.!?)]$/.test(t) ? t : `${t}.`;
}

export interface IssueCounts {
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

const EMPTY: IssueCounts = { errors: [], warnings: [] };

function group(issues: ValidationIssue[]): IssueCounts {
  return {
    errors: issues.filter((i) => i.severity === 'error'),
    warnings: issues.filter((i) => i.severity === 'warning'),
  };
}

export function nodeIssues(report: ValidationReport | null, nodeId: string): IssueCounts {
  return report ? group(report.issues.filter((i) => i.nodeId === nodeId && !i.edgeId)) : EMPTY;
}

export function edgeIssues(report: ValidationReport | null, edgeId: string): IssueCounts {
  return report ? group(report.issues.filter((i) => i.edgeId === edgeId)) : EMPTY;
}

/** Issues tied to neither a node nor an edge (item name, size, …). */
export function processIssues(report: ValidationReport | null): IssueCounts {
  return report ? group(report.issues.filter((i) => !i.nodeId && !i.edgeId)) : EMPTY;
}

/** A time on the page, in SCO time (sco-time.ts): SCO's own times as written, the Workbench's at SCO's offset. */
export function formatTime(value: string | null | undefined): string {
  return formatScoTime(value);
}

/** A duration in the units that fit it: "250 ms", "4.2 s", "3 min 12 s", "2 h 5 min", "1 day 3 h". */
export function formatMs(ms: number | null | undefined): string {
  return formatDuration(ms);
}

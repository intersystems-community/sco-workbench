import {
  CLOSE_COMMENT_MAX,
  type AnalysisStage,
  type LiveAnalysis,
  type ProcessSummary,
} from '../services/analysis.models';
import type { IssueDetail } from '../services/issue.service';

/**
 * Pure helpers behind the issue page's analysis card (design §15.4): reading
 * SCO's `latestAnalysis`, deciding which card state applies, the default process
 * for Run analysis, and the close-comment rules.
 */

/** The fields of SCO's `latestAnalysis` the card reads. SCO omits empty values. */
export interface LatestAnalysis {
  readonly status: string | null;
  readonly recommendation: string | null;
  readonly statusMessage: string | null;
  readonly supportingData: string | null;
  readonly processName: string | null;
  readonly runSequence: number | null;
}

export type CardMode = 'none' | 'live' | 'completed' | 'failed' | 'closed';

export function readLatestAnalysis(issue: Pick<IssueDetail, 'latestAnalysis'>): LatestAnalysis | null {
  const raw = issue.latestAnalysis;
  if (!raw || typeof raw !== 'object') return null;
  const text = (key: string): string | null => {
    const v = raw[key];
    if (typeof v === 'string') return v.trim() ? v : null;
    return typeof v === 'number' ? String(v) : null;
  };
  const seq = raw['runSequence'];
  const runSequence = typeof seq === 'number' ? seq : typeof seq === 'string' && seq.trim() ? Number(seq) : null;
  return {
    status: text('status'),
    recommendation: text('recommendation'),
    statusMessage: text('statusMessage'),
    supportingData: text('supportingData'),
    processName: text('processName'),
    runSequence: runSequence !== null && Number.isFinite(runSequence) ? runSequence : null,
  };
}

/**
 * SCO's IssueAnalysis.status → the coarse stage, before the live endpoint answers
 * (design §13.2). A status this version doesn't know is treated as finished, so the
 * card never claims a run is in progress that SCO no longer reports as one.
 */
export function stageFromStatus(status: string | null): AnalysisStage {
  switch ((status ?? '').trim().toLowerCase()) {
    case '':
      return 'none';
    case 'created':
      return 'queued';
    case 'in progress':
      return 'dispatching';
    case 'running custom bp':
    case 'workflow':
    case 'awaiting sam run':
    case 'running sam':
      return 'running';
    case 'failed':
      return 'failed';
    default:
      return 'completed';
  }
}

export function isIssueClosed(issue: Pick<IssueDetail, 'status'>): boolean {
  return issue.status.trim().toLowerCase() === 'closed';
}

/** Which card state applies. The live stage wins over SCO's cached status. */
export function cardMode(
  issue: Pick<IssueDetail, 'status' | 'latestAnalysis'>,
  live: LiveAnalysis | null,
): CardMode {
  if (isIssueClosed(issue)) return 'closed';
  const stage = live ? live.stage : stageFromStatus(readLatestAnalysis(issue)?.status ?? null);
  if (stage === 'none') return 'none';
  if (stage === 'completed' || stage === 'failed') return stage;
  return 'live';
}

/** One choice in Run analysis: a Workbench process, or the issue's own process built elsewhere. */
export interface RunOption {
  readonly itemName: string;
  readonly label: string;
  /** Not built in SCO Workbench: SCO runs it, but its steps can't be shown. */
  readonly external: boolean;
}

/**
 * The processes Run analysis offers: the Workbench's for the issue's type and, when
 * the issue (or its last analysis) names a process that is not one of them, that
 * one first — re-running must not silently switch an issue to another process.
 */
export function runOptions(issue: Pick<IssueDetail, 'processName' | 'latestAnalysis'>, processes: readonly ProcessSummary[]): RunOption[] {
  const ours = processes.map((p) => ({ itemName: p.itemName, label: p.currentRev !== null ? `${p.itemName} (v${p.currentRev})` : p.itemName, external: false }));
  const own = issue.processName?.trim() || readLatestAnalysis(issue)?.processName?.trim() || '';
  if (!own || ours.some((o) => o.itemName === own)) return ours;
  return [{ itemName: own, label: `${own} (not built in SCO Workbench)`, external: true }, ...ours];
}

/** Run analysis defaults to the issue's own process when it is one of ours, else the first. */
export function defaultProcess(
  issue: Pick<IssueDetail, 'processName' | 'latestAnalysis'>,
  processes: readonly ProcessSummary[],
): string {
  const options = runOptions(issue, processes);
  const preferred = [issue.processName ?? null, readLatestAnalysis(issue)?.processName ?? null];
  const match = preferred.find((name) => !!name && options.some((o) => o.itemName === name));
  return match ?? options[0]?.itemName ?? '';
}

/** The comment the Close dialog opens with; it becomes SCO's resolutionNote. */
export function closePrefill(recommendation: string | null): string {
  const text = recommendation?.trim();
  return text ? `Accepted recommendation: ${text}`.slice(0, CLOSE_COMMENT_MAX) : '';
}

/** Why a close comment can't be submitted, or null when it can. */
export function closeCommentError(comment: string): string | null {
  if (!comment.trim()) return 'Enter a comment: SCO keeps it as the issue’s resolution note.';
  if (comment.length > CLOSE_COMMENT_MAX) {
    return `The comment is ${comment.length} characters; SCO allows at most ${CLOSE_COMMENT_MAX}.`;
  }
  return null;
}

/**
 * Whether the issue page shows the analysis card: whenever an analysis exists, or
 * a Workbench process could run one. A closed issue is read-only, so without an
 * analysis there is nothing for the card to say.
 */
export function analysisCardVisible(
  issue: Pick<IssueDetail, 'status' | 'latestAnalysis'>,
  processes: readonly ProcessSummary[] | null,
): boolean {
  if (readLatestAnalysis(issue)) return true;
  return !isIssueClosed(issue) && (processes?.length ?? 0) > 0;
}

export interface DetailSections {
  readonly card: boolean;
  /** The "What now?" tile, unless the analysis card has taken its place. */
  readonly whatNow: boolean;
  /** The RESOLUTION note, unless the card already shows it ("Closed: …"). */
  readonly resolution: boolean;
}

export function detailSections(
  issue: IssueDetail | null,
  loading: boolean,
  processes: readonly ProcessSummary[] | null,
): DetailSections {
  if (!issue) return { card: false, whatNow: false, resolution: false };
  const card = !loading && analysisCardVisible(issue, processes);
  return {
    card,
    whatNow: !issue.issueData && !loading && processes !== null && !card,
    resolution: !!issue.resolutionNote && !(card && isIssueClosed(issue)),
  };
}

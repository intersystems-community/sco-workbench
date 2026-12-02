/**
 * Words for a preview on a record whose real run never reaches the node
 * (backend preview.ts offPathOf). The preview still evaluates every decision above
 * the node so its SQL can be checked, and the user must not mistake that check
 * for what a run on the record would do.
 */
import type { PreviewOffPath } from '../../services/process.models';

export interface OffPathText {
  headline: string;
  /** Where a real run on the record goes instead, and what the preview checked. */
  detail: string;
}

/** "n4", "n4 or n8", "n4, n8 or n10". */
export function orList(ids: readonly string[]): string {
  return ids.length <= 1 ? (ids[0] ?? '') : `${ids.slice(0, -1).join(', ')} or ${ids[ids.length - 1]}`;
}

/**
 * The decision values above the node (listed under the box) already show each value, so the
 * words only say where the run goes and what that means for this test.
 */
export function offPathText(nodeId: string, off: PreviewOffPath): OffPathText {
  if (off.reason === 'unconfirmed') {
    return {
      headline: `A real run on this record may not reach ${nodeId}: ${off.nodeId} has no tested SQL yet.`,
      detail: `Only ${nodeId}'s SQL was checked. Test ${off.nodeId} first, then test ${nodeId} again.`,
    };
  }
  const where =
    off.reason === 'undetermined'
      ? `It stops at ${off.nodeId}, which has no value here, and ends as undetermined.`
      : off.reason === 'nomatch'
        ? `It stops at ${off.nodeId}: no branch matches its value.`
        : off.recommendation
          ? `It stops at ${off.nodeId} and ends at ${off.to}: "${off.recommendation.replace(/[.\s]+$/, '')}".`
          : `It takes ${off.nodeId}'s "${off.edgeLabel}" branch to ${off.to} instead.`;
  const skipped = off.skipped.length
    ? ` It never works out ${orList(off.skipped)}; ${off.skipped.length === 1 ? 'its value' : 'their values'} here ${off.skipped.length === 1 ? 'was' : 'were'} computed only for this check.`
    : '';
  return {
    headline: `A real run on this record never reaches ${nodeId}.`,
    detail: `${where}${skipped} Only ${nodeId}'s SQL was checked; to test it as a run would, use a record whose path reaches ${nodeId}.`,
  };
}

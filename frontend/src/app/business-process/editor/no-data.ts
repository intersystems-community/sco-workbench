/**
 * Words for a preview on an empty bound table (backend stand-ins.ts): the SQL ran
 * on stand-in values, so it was checked, but its value is whatever an empty table
 * gives and must never read as an answer.
 */
import type { PreviewNoData } from '../../services/process.models';

/** The uid prefix of a stand-in preview record (backend stand-ins.ts); never shown as "Run on". */
export const STAND_IN_PREFIX = 'WBEXAMPLE-';

export interface NoDataText {
  headline: string;
  checked: string;
  notChecked: string;
}

export function noDataText(nodeId: string, nd: PreviewNoData, value: string): NoDataText {
  return {
    headline: `Not previewed on data: ${nd.boundType} has no records in Supply Chain Orchestrator yet.`,
    checked: `The SQL prepares and runs in SCO, returns the right shape, and binds its parameters, on stand-in values instead of a real record.`,
    notChecked:
      `Whether it answers your question. With no records it gives ${value === '' ? 'no value' : `"${value}"`} for any question, so that is not a result. ` +
      `Preview ${nodeId} on a real record once ${nd.boundType} has records.`,
  };
}

/** The stand-in values a preview bound, to label them in the parameter list. */
export function standInValues(nd: PreviewNoData | undefined): ReadonlySet<string> {
  return new Set((nd?.standIns ?? []).map((s) => s.value));
}

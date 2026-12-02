/**
 * Shared fixtures for the analysis-card specs (imported by *.spec.ts only).
 */
import type { ProcessSummary } from '../services/analysis.models';
import type { IssueDetail } from '../services/issue.service';

export function issueOf(over: Partial<IssueDetail> = {}): IssueDetail {
  return {
    uid: 'g-1',
    description: 'Shipment SS-2077 arrives early',
    kpi: 'EarlyArrival',
    severity: 'High',
    urgency: null,
    status: 'Open',
    created: null,
    impactedObjectType: 'SupplyShipment',
    impactedObjectId: 'SS-2077',
    triggerType: 'KPI',
    issueData: null,
    resolutionNote: null,
    latestAnalysis: null,
    ...over,
  };
}

export function processOf(itemName: string, over: Partial<ProcessSummary> = {}): ProcessSummary {
  return { id: itemName, itemName, bindingType: 'SupplyShipment', state: 'deployed', currentRev: 3, ...over };
}

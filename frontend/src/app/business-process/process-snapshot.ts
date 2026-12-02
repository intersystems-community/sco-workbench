/**
 * What the assistant sees of the Business Processes page (the guided
 * controller's snapshot): either the case list or the open case's tree,
 * statuses and validation. Pure and size-capped — it goes out with every turn.
 */
import type { DefinitionInput, ProcessCase, ProcessSummary, ValidationReport } from '../services/process.models';
import { stateBadge } from './process-state';
import { childEdges, topDownOrder } from './tree-ops';
import { GUIDED_FIELDS } from './guided-fields';

export const SNAPSHOT_LIST_CAP = 25;
export const SNAPSHOT_ISSUE_CAP = 20;

export function listSnapshot(processes: ProcessSummary[], loading: boolean, error: string | null): Record<string, unknown> {
  return {
    mode: 'the Business Processes list',
    ...(loading ? { listStatus: 'still loading' } : {}),
    ...(error ? { listError: error } : {}),
    processCount: processes.length,
    processes: processes.slice(0, SNAPSHOT_LIST_CAP).map((p) => ({
      caseId: p.id,
      itemName: p.itemName,
      boundType: p.bindingType,
      state: stateBadge(p).label,
      decisions: p.decisionCount,
      unresolved: p.unresolvedCount,
      ...(p.lastError ? { lastError: p.lastError } : {}),
    })),
    ...(processes.length > SNAPSHOT_LIST_CAP ? { processesNote: `only the first ${SNAPSHOT_LIST_CAP} are listed` } : {}),
  };
}

export interface CaseSnapshotInput {
  pc: ProcessCase | null;
  draft: DefinitionInput;
  dirty: boolean;
  validation: ValidationReport | null;
  selectedNodeId: string | null;
  tab: string;
}

export function caseSnapshot(s: CaseSnapshotInput): Record<string, unknown> {
  const order = topDownOrder(s.draft);
  const nodes = new Map(s.draft.nodes.map((n) => [n.id, n]));
  const tree = order.map((id) => {
    const n = nodes.get(id)!;
    const status = s.pc?.nodeStatus[id];
    const logic = s.pc?.nodeLogic[id];
    return {
      id,
      kind: n.kind,
      ...(n.kind !== 'start' ? { text: n.text } : {}),
      ...(status ? { status: status.status } : {}),
      ...(logic ? { resultVariable: logic.variableName } : {}),
      // The edge ids are what edges.<id>.label / .fallback / .remove name.
      branches: childEdges(s.draft, id).map((e, i) => ({
        edge: e.id,
        ...(n.kind === 'workflow' ? { option: String.fromCharCode(65 + i) } : {}),
        label: e.fallback ? 'Otherwise (fallback)' : e.label || '(no label)',
        to: e.to,
      })),
    };
  });
  const issues = s.validation?.issues ?? [];
  return {
    mode: s.pc ? 'editing a business process' : 'creating a new business process (not saved yet)',
    ...(s.pc ? { caseId: s.pc.id, state: stateBadge(s.pc).label, everDeployed: s.pc.everDeployed } : {}),
    itemName: s.draft.itemName,
    boundObjectType: s.draft.binding.impactedObjectType,
    poolSize: s.draft.poolSize,
    sqlGenerator: s.draft.sqlGenerator,
    unsavedChanges: s.dirty,
    tab: s.tab,
    ...(s.selectedNodeId ? { selectedNode: s.selectedNodeId } : {}),
    tree,
    validFieldPaths: GUIDED_FIELDS,
    validation: s.validation
      ? {
          ok: s.validation.ok,
          issues: issues.slice(0, SNAPSHOT_ISSUE_CAP).map((i) => `${i.severity}${i.nodeId ? ` ${i.nodeId}` : ''}: ${i.message}`),
        }
      : 'not checked yet',
  };
}

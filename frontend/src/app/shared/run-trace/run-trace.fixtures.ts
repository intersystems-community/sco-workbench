/**
 * Shared fixtures for the run-trace specs (imported by *.spec.ts only).
 */
import type { LiveAnalysis, ProcessDefinition, RunStepDto } from '../../services/analysis.models';

/**
 * EarlyArrivalBP-like tree:
 *   n1 start ─e1→ n2 if ─e2 Yes→ n3 switch ─e4 "Late"→ n5 leaf
 *                      │                   └e5 default→ n6 leaf
 *                      └e3 No → n4 leaf
 */
export function sampleDefinition(): ProcessDefinition {
  return {
    id: '7',
    caseUid: 'c-7',
    itemName: 'EarlyArrivalBP',
    binding: { impactedObjectType: 'SupplyShipment' },
    poolSize: 2,
    sqlGenerator: 'mock',
    nodes: [
      { id: 'n1', kind: 'start', text: 'Start' },
      { id: 'n2', kind: 'if', text: 'More shipments coming today?' },
      { id: 'n3', kind: 'switch', text: 'Carrier status' },
      { id: 'n4', kind: 'leaf', text: 'Accept early arrival' },
      { id: 'n5', kind: 'leaf', text: 'Escalate to carrier' },
      { id: 'n6', kind: 'leaf', text: 'Review manually' },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0 },
      { id: 'e2', from: 'n2', to: 'n3', label: 'Yes', order: 0 },
      { id: 'e3', from: 'n2', to: 'n4', label: 'No', order: 1 },
      { id: 'e4', from: 'n3', to: 'n5', label: 'Late', order: 0 },
      { id: 'e5', from: 'n3', to: 'n6', label: 'default', order: 1 },
    ],
    nextNodeSeq: 7,
    updatedAt: '2026-10-01T00:00:00Z',
  };
}

export function step(over: Partial<RunStepDto> & Pick<RunStepDto, 'nodeId'>): RunStepDto {
  return {
    id: `s-${over.nodeId}-${Math.random().toString(36).slice(2, 7)}`,
    kind: 'decision',
    label: over.nodeId,
    status: 'done',
    startedAt: '2026-10-16 08:00:00',
    endedAt: '2026-10-16 08:00:01',
    durationMs: 12,
    input: null,
    output: null,
    ...over,
  };
}


export function liveOf(over: Partial<LiveAnalysis> = {}): LiveAnalysis {
  return {
    issueUid: 'g-1',
    analysis: {
      id: 11,
      runSequence: 2,
      processName: 'EarlyArrivalBP',
      status: 'running custom bp',
      statusMessage: null,
      recommendation: null,
      supportingData: null,
      sessionId: 99,
      createdAt: '2026-10-16 07:59:00',
    },
    stage: 'running',
    headline: 'n2 · running query',
    terminal: false,
    steps: [],
    revision: { caseId: '7', rev: 4, itemName: 'EarlyArrivalBP' },
    serverNow: '2026-10-16T08:00:12Z',
    ...over,
  };
}

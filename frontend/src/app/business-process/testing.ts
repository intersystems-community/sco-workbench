/**
 * Fixtures for the Business Process specs (imported by *.spec.ts only): the
 * design §3.3 EarlyArrivalBP case, a plan, and a preview.
 */
import type {
  DeployPlan,
  NodeLogic,
  PreviewResult,
  ProcessCase,
  ProcessDefinition,
  ValidationReport,
} from '../services/process.models';

export function sampleDefinition(over: Partial<ProcessDefinition> = {}): ProcessDefinition {
  return {
    id: '7',
    caseUid: '6f1c2a9e-0000-4000-8000-000000000007',
    itemName: 'EarlyArrivalBP',
    binding: { impactedObjectType: 'SupplyShipment' },
    poolSize: 2,
    sqlGenerator: 'mock',
    nodes: [
      { id: 'n1', kind: 'start', text: '' },
      { id: 'n2', kind: 'if', text: 'There are more shipments coming today' },
      { id: 'n3', kind: 'switch', text: 'The shipment value is' },
      { id: 'n4', kind: 'leaf', text: 'Receive the shipment as normal' },
      { id: 'n5', kind: 'leaf', text: 'Refuse delivery' },
      { id: 'n6', kind: 'leaf', text: 'Route to alternate warehouse dock' },
      { id: 'n7', kind: 'leaf', text: 'Halt competing deliveries' },
    ],
    edges: [
      { id: 'n1-n2', from: 'n1', to: 'n2', label: '', order: 0 },
      { id: 'n2-n3', from: 'n2', to: 'n3', label: 'Yes', order: 0 },
      { id: 'n2-n4', from: 'n2', to: 'n4', label: 'No', order: 1 },
      { id: 'n3-n5', from: 'n3', to: 'n5', label: '<1000', order: 0 },
      { id: 'n3-n6', from: 'n3', to: 'n6', label: '1000-5000', order: 1 },
      { id: 'n3-n7', from: 'n3', to: 'n7', label: '>5000', order: 2 },
    ],
    nextNodeSeq: 8,
    updatedAt: '2026-10-14T10:00:00.000Z',
    ...over,
  };
}

export function okValidation(over: Partial<ValidationReport> = {}): ValidationReport {
  return { ok: true, issues: [], answerTypes: { n2: 'boolean', n3: 'number' }, edgeMeaning: {}, ...over };
}

export function sampleLogic(over: Partial<NodeLogic> = {}): NodeLogic {
  return {
    nodeId: 'n2',
    logicHash: 'h1',
    pathHash: 'p1',
    interpretation: 'Another inbound shipment is due today and has not arrived.',
    question: 'Besides this shipment, which inbound SupplyShipments are due today and not arrived?',
    variableName: 'moreShipmentsToday',
    answerType: 'boolean',
    query: {
      shape: 'set',
      rowSet: 'SELECT s.uid FROM SC_Data.SupplyShipment s\nWHERE CAST(s.estimatedTimeOfArrival AS DATE) = CAST(:run_now AS DATE)\n  AND s.uid <> :impacted_uid',
      key: 'uid',
      aggregate: { fn: 'exists' },
      orderBy: [{ column: 'estimatedTimeOfArrival', dir: 'asc' }],
      answer: 'SELECT CASE WHEN EXISTS (…) THEN 1 ELSE 0 END AS answer',
    },
    source: { by: 'mock', generatedAt: '2026-10-14T14:02:00.000Z' },
    confirmedAt: '2026-10-14T14:05:00.000Z',
    ...over,
  };
}

export function sampleCase(over: Partial<ProcessCase> = {}): ProcessCase {
  const definition = over.definition ?? sampleDefinition();
  return {
    id: definition.id,
    itemName: definition.itemName,
    bindingType: definition.binding.impactedObjectType,
    state: 'draft',
    currentRev: null,
    everDeployed: false,
    poolSize: definition.poolSize,
    sqlGenerator: definition.sqlGenerator,
    decisionCount: 2,
    unresolvedCount: 2,
    lastError: null,
    updatedAt: definition.updatedAt,
    caseUid: definition.caseUid,
    nodeLogic: {},
    drafts: {},
    nodeStatus: {
      n2: { nodeId: 'n2', status: 'unconfirmed', hasDraft: false },
      n3: { nodeId: 'n3', status: 'unconfirmed', hasDraft: false },
    },
    validation: okValidation(),
    className: 'SC.Workbench.Process7.BP.EarlyArrivalBPProcess',
    versions: [],
    draftVersion: null,
    ...over,
    definition,
  };
}

export function samplePlan(over: Partial<DeployPlan> = {}): DeployPlan {
  return {
    caseId: '7',
    mode: 'update',
    currentRev: 3,
    targetRev: 4,
    resolve: [],
    changes: [{ nodeId: 'n6', summary: "Recommendation text: 'Route to alternate warehouse dock' → 'Route to dock B'" }],
    blockers: [],
    warnings: [],
    actions: [
      { op: 'dryCompile', class: 'C', detail: 'Test-compile the new version (no effect on the running process)' },
      { op: 'importCompile', class: 'C', rev: 4, detail: 'Compile version r4' },
      { op: 'verify', expect: { rev: 4, enabled: true, poolSize: 2 }, detail: 'Check that r4 is running' },
    ],
    observed: {
      classExists: true,
      classSourceMatches: true,
      specCaseUid: 'x',
      specRev: 3,
      item: { exists: true, enabled: true, className: 'C', poolSize: 2, jobs: 2 },
      production: { name: 'SC.Production', running: true },
      queueAndRouter: 'enabled',
      systemClasses: { installed: 1, expected: 1 },
      analysesInFlight: 0,
      openIssues: 0,
      kpis: [],
      aiCredentials: 'unknown',
    },
    settingsOnly: false,
    planHash: 'sha256:9c1e',
    computedAt: '2026-10-14T14:10:00.000Z',
    ...over,
  };
}

export function samplePreview(over: Partial<PreviewResult> = {}): PreviewResult {
  return {
    nodeId: 'n2',
    record: 'SS-1044',
    asOf: '2026-10-14T14:00:00.000Z',
    answerType: 'boolean',
    value: 'yes',
    outcome: 'edge',
    edge: { edgeId: 'n2-n3', label: 'Yes', to: 'n3' },
    answer: {
      sql: 'SELECT … WHERE uid <> ?',
      markedSql: 'SELECT s.uid FROM SC_Data.SupplyShipment s\nWHERE s.uid <> :impacted_uid',
      params: [{ source: 'impacted.uid', value: 'SS-1044' }],
      raw: null,
      ms: 4,
    },
    evidence: {
      columns: ['uid', 'estimatedTimeOfArrival'],
      rows: [
        { uid: 'SS-1045', estimatedTimeOfArrival: '2026-10-14 13:00' },
        { uid: 'SS-1050', estimatedTimeOfArrival: '2026-10-14 16:30' },
      ],
      total: 2,
    },
    outputs: { earliestOtherShipmentUid: 'SS-1045' },
    ancestors: [],
    flags: [],
    warnings: [],
    ms: 4,
    ...over,
  };
}

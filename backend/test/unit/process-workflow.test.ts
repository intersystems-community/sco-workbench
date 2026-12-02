import { describe, it, expect } from 'vitest';
import type { ProcessDefinition } from '../../src/process/process-definition.model.js';
import { validateDefinition, validateLogic } from '../../src/process/process-validator.js';
import { buildTree, decisionAncestorsOf, workflowOptionsOf } from '../../src/process/process-tree.js';
import { buildSpec } from '../../src/process/spec-renderer.js';
import { generateProcessClass, hasWorkflow, WORKFLOW_ITEM } from '../../src/process/process-generator.js';
import { computePathHash, nodeStatuses } from '../../src/process/staleness.js';
import { earlyArrivalDefinition, earlyArrivalLogic } from '../fixtures/early-arrival.js';

/** n2 (If) Yes → n3 workflow: A Approve expedite → n5, B Reject → n6; n2 No → n4. */
function approval(over: Partial<ProcessDefinition> = {}): ProcessDefinition {
  return earlyArrivalDefinition({
    nextNodeSeq: 9,
    nodes: [
      { id: 'n1', kind: 'start', text: 'Issue on SupplyShipment' },
      { id: 'n2', kind: 'if', text: 'There are more shipments coming today' },
      { id: 'n3', kind: 'workflow', text: 'Approve expediting this shipment by air?' },
      { id: 'n4', kind: 'leaf', text: 'Receive the shipment as normal' },
      { id: 'n5', kind: 'leaf', text: 'Book the air freight' },
      { id: 'n6', kind: 'leaf', text: 'Wait for the next truck' },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0 },
      { id: 'e2', from: 'n2', to: 'n4', label: 'No', order: 0 },
      { id: 'e3', from: 'n2', to: 'n3', label: 'Yes', order: 1 },
      { id: 'e4', from: 'n3', to: 'n5', label: 'Approve expedite', order: 0 },
      { id: 'e5', from: 'n3', to: 'n6', label: 'Reject', order: 1 },
    ],
    ...over,
  });
}

const logic = () => ({ n2: earlyArrivalLogic().n2! });
const codes = (def: ProcessDefinition) => validateDefinition(def).issues.filter((i) => i.severity === 'error').map((i) => i.code);

describe('workflow node — validation', () => {
  it('a workflow with two named options is valid, and its branches mean the choices', () => {
    const r = validateDefinition(approval());
    expect(r.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(r.answerTypes.n3).toBe('label');
    expect(r.edgeMeaning.e4).toBe('the person chooses A: Approve expedite');
    expect(r.edgeMeaning.e5).toBe('the person chooses B: Reject');
  });

  it('keys follow the branch order, not the edge ids', () => {
    const def = approval({ edges: approval().edges.map((e) => (e.id === 'e4' ? { ...e, order: 1 } : e.id === 'e5' ? { ...e, order: 0 } : e)) });
    expect(workflowOptionsOf(buildTree(def), 'n3').map((o) => [o.key, o.text])).toEqual([['A', 'Reject'], ['B', 'Approve expedite']]);
  });

  it('needs its task text, within the limit', () => {
    expect(codes(approval({ nodes: approval().nodes.map((n) => (n.id === 'n3' ? { ...n, text: '  ' } : n)) }))).toContain('WORKFLOW_EMPTY');
    expect(codes(approval({ nodes: approval().nodes.map((n) => (n.id === 'n3' ? { ...n, text: 'x'.repeat(301) } : n)) }))).toContain('WORKFLOW_TOO_LONG');
  });

  it('needs 2 to 6 options', () => {
    const one = approval({ nodes: approval().nodes.filter((n) => n.id !== 'n6'), edges: approval().edges.filter((e) => e.id !== 'e5') });
    expect(codes(one)).toContain('WORKFLOW_OPTIONS');
    const leaves = Array.from({ length: 7 }, (_, i) => ({ id: `n${10 + i}`, kind: 'leaf' as const, text: `Do ${i}` }));
    const seven = approval({
      nextNodeSeq: 20,
      nodes: [...approval().nodes.filter((n) => n.id !== 'n5' && n.id !== 'n6'), ...leaves],
      edges: [...approval().edges.filter((e) => e.from !== 'n3'), ...leaves.map((l, i) => ({ id: `x${i}`, from: 'n3', to: l.id, label: `Option ${i}`, order: i }))],
    });
    expect(codes(seven)).toContain('WORKFLOW_OPTIONS');
  });

  it('refuses an empty, too long, multi-line or repeated option, naming it by its key', () => {
    const withLabel = (label: string) => approval({ edges: approval().edges.map((e) => (e.id === 'e5' ? { ...e, label } : e)) });
    for (const label of ['', 'x'.repeat(81), 'two\nlines', 'APPROVE EXPEDITE']) {
      const issues = validateDefinition(withLabel(label)).issues.filter((i) => i.code === 'WORKFLOW_OPTION_TEXT');
      expect(issues, JSON.stringify(label)).toHaveLength(1);
      expect(issues[0]!.message).toMatch(/option B/i);
      expect(issues[0]!.edgeId).toBe('e5');
    }
  });

  it('never parses an option as a branch label: "<1000" or "not ready" are plain text', () => {
    const def = approval({ edges: approval().edges.map((e) => (e.id === 'e4' ? { ...e, label: '<1000' } : e.id === 'e5' ? { ...e, label: 'not ready' } : e)) });
    expect(codes(def)).toEqual([]);
  });

  it('has no fallback branch', () => {
    expect(codes(approval({ edges: approval().edges.map((e) => (e.id === 'e5' ? { ...e, fallback: true } : e)) }))).toContain('WORKFLOW_NO_FALLBACK');
  });

  it('allows workflows one after another on a path: different people decide in turn', () => {
    // n3's option A leads to another workflow n7.
    const nested = approval({
      nextNodeSeq: 10,
      nodes: [...approval().nodes.filter((n) => n.id !== 'n5'), { id: 'n7', kind: 'workflow', text: 'Finance: sign off?' }, { id: 'n8', kind: 'leaf', text: 'Go' }, { id: 'n9', kind: 'leaf', text: 'Stop' }],
      edges: [...approval().edges.filter((e) => e.id !== 'e4'), { id: 'e4', from: 'n3', to: 'n7', label: 'Approve', order: 0 }, { id: 'e7', from: 'n7', to: 'n8', label: 'Yes', order: 0 }, { id: 'e8', from: 'n7', to: 'n9', label: 'No', order: 1 }],
    });
    expect(codes(nested)).toEqual([]);
    const bpl = generateProcessClass(nested, logic(), 2, 5).bplSource;
    expect(bpl.match(/<call /g)).toHaveLength(2);
    expect(bpl.match(/<sync /g)).toHaveLength(2);
    // The second ask sits inside the first one's option A.
    expect(bpl.indexOf('context.AskBegin("n7")')).toBeGreaterThan(bpl.indexOf("<case name='A · Approve' condition='(context.wfChoice = \"A\")'>"));
  });

  it('needs no SQL: it has no node status and is never listed for resolution', () => {
    const statuses = nodeStatuses(approval(), logic(), {});
    expect(Object.keys(statuses)).toEqual(['n2']);
  });
});

describe('workflow node — a later decision may use the choice', () => {
  /** n3's option A leads to n7, a Switch over the choice (A/B). */
  function below(): ProcessDefinition {
    return approval({
      nextNodeSeq: 10,
      nodes: [...approval().nodes.filter((n) => n.id !== 'n5'), { id: 'n7', kind: 'switch', text: 'Which option did n3 choose' }, { id: 'n8', kind: 'leaf', text: 'Air' }, { id: 'n9', kind: 'leaf', text: 'Truck' }],
      edges: [...approval().edges.filter((e) => e.id !== 'e4'), { id: 'e4', from: 'n3', to: 'n7', label: 'Approve', order: 0 }, { id: 'e7', from: 'n7', to: 'n8', label: 'A', order: 0 }, { id: 'e8', from: 'n7', to: 'n9', label: 'B', order: 1 }],
    });
  }
  const n7 = {
    nodeId: 'n7',
    question: 'Which option did n3 choose?',
    interpretation: '',
    answerType: 'label' as const,
    labels: ['A', 'B'],
    variableName: 'chosenOption',
    query: { shape: 'scalar' as const, answer: 'SELECT :node_n3 AS answer' },
    source: { by: 'manual' as const, generatedAt: '' },
    confirmedAt: '',
    logicHash: '',
    pathHash: '',
  };

  it('the workflow is an ancestor value source, and :node_n3 validates without node logic', () => {
    expect(decisionAncestorsOf(buildTree(below()), 'n7')).toEqual(['n2', 'n3']);
    expect(validateLogic(below(), logic(), n7)).toEqual([]);
  });

  it('rewording an option does not invalidate the decisions below it; adding one does', () => {
    const base = computePathHash(below(), logic(), 'n7');
    const reworded = below();
    reworded.edges = reworded.edges.map((e) => (e.id === 'e5' ? { ...e, label: 'Reject it' } : e));
    expect(computePathHash(reworded, logic(), 'n7')).toBe(base);
    const more = below();
    more.nodes = [...more.nodes, { id: 'n10', kind: 'leaf', text: 'Escalate' }];
    more.nextNodeSeq = 11;
    more.edges = [...more.edges, { id: 'e9', from: 'n3', to: 'n10', label: 'Escalate', order: 2 }];
    expect(computePathHash(more, logic(), 'n7')).not.toBe(base);
  });
});

describe('workflow node — spec and generated BPL', () => {
  const def = approval();
  const g = generateProcessClass(def, logic(), 2, 4);
  const bpl = g.bplSource;

  it('the spec carries the task text and the options by key', () => {
    expect(buildSpec(def, logic(), 2, 4).nodes.n3).toEqual({
      kind: 'workflow',
      label: 'Approve expediting this shipment by air?',
      text: 'Approve expediting this shipment by air?',
      options: [{ key: 'A', text: 'Approve expedite' }, { key: 'B', text: 'Reject' }],
    });
    expect(hasWorkflow(def)).toBe(true);
    expect(hasWorkflow(earlyArrivalDefinition())).toBe(false);
  });

  it('sends exactly one task, to the workflow item, and syncs on that call only', () => {
    expect(bpl.match(/<call /g)).toHaveLength(1);
    expect(bpl.match(/<sync /g)).toHaveLength(1);
    expect(bpl).toContain(`<call name='n3 · Task' target='${WORKFLOW_ITEM}' async='1'>`);
    expect(bpl).toContain(`<sync name='n3 · Wait for a decision' calls='n3 · Task' type='all'/>`);
    expect(bpl).toContain(`<request type='EnsLib.Workflow.TaskRequest'>`);
    expect(bpl).toContain(`<assign property='context.wfChoice' value='callresponse.%Action' action='set'/>`);
    // No user named: IRIS Workflow gives the task to every member of the role.
    expect(bpl).not.toContain('%UserName');
    expect(bpl).not.toContain('TaskUser');
    for (const banned of ['<sql', '<alert', '<transform', 'SendRequest', '%Save', 'context.issueId']) expect(bpl).not.toContain(banned);
  });

  it('registers the options and links the task before waiting, and reads the decision after', () => {
    const order = ['context.AskBegin("n3")', "<call name='n3 · Task'", 'context.AskWaiting("n3", process.%SessionId, process.%ConfigName)', "<sync name='n3", 'context.AskEnd("n3")'];
    const at = order.map((s) => bpl.indexOf(s));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('branches on each key, cancels on an empty choice, and never falls through silently', () => {
    expect(bpl).toContain(`<case name='Cancelled' condition='(context.wfChoice = "")'>`);
    expect(bpl).toContain('do context.WorkflowCancelled("n3")');
    expect(bpl).toContain(`<case name='A · Approve expedite' condition='(context.wfChoice = "A")'>`);
    expect(bpl).toContain(`<case name='B · Reject' condition='(context.wfChoice = "B")'>`);
    expect(bpl.indexOf('do context.Recommend("n5")')).toBeGreaterThan(bpl.indexOf("<case name='A · Approve expedite'"));
    expect(bpl.indexOf('do context.Recommend("n6")')).toBeGreaterThan(bpl.indexOf("<case name='B · Reject'"));
    expect(bpl).toContain('do context.NoRuleMatched("n3")');
    // Still one Finalise after everything.
    expect(bpl.split('do context.Finalise()').length - 1).toBe(1);
  });

  it('user text reaches the BPL only escaped', () => {
    const tricky = approval({ edges: approval().edges.map((e) => (e.id === 'e4' ? { ...e, label: `Ship <now> & "fast" ]]>` } : e)) });
    const src = generateProcessClass(tricky, logic(), 2, 4).bplSource;
    // The JSON spec block is not XML; the BPL block is.
    const out = src.slice(src.indexOf('XData BPL'));
    expect(out).toContain(`A · Ship &lt;now&gt; &amp; "fast" ]]&gt;`);
    expect(out).not.toContain('<now>');
  });

  it('a process without a workflow still sends nothing', () => {
    const plain = generateProcessClass(earlyArrivalDefinition(), earlyArrivalLogic(), 3, 4).bplSource;
    for (const banned of ['<call', '<sync', 'AskBegin']) expect(plain).not.toContain(banned);
  });
});

describe('workflow node — previewing a decision below it', () => {
  it('takes the option whose branch leads to the decision as the workflow’s value', async () => {
    const { evaluateAncestors, MarkerValues } = await import('../../src/process/sql/preview.js');
    const def = approval({
      nextNodeSeq: 10,
      nodes: [...approval().nodes.filter((n) => n.id !== 'n6'), { id: 'n7', kind: 'switch', text: 'Which option was chosen' }, { id: 'n8', kind: 'leaf', text: 'x' }, { id: 'n9', kind: 'leaf', text: 'y' }],
      edges: [...approval().edges.filter((e) => e.id !== 'e5'), { id: 'e5', from: 'n3', to: 'n7', label: 'Reject', order: 1 }, { id: 'e7', from: 'n7', to: 'n8', label: 'A', order: 0 }, { id: 'e8', from: 'n7', to: 'n9', label: 'B', order: 1 }],
    });
    const runner = { run: async () => ({ ok: true as const, columns: ['answer'], rows: [{ answer: 'yes' }], ms: 1 }), prepareError: async () => null, now: async () => '2026-10-15 09:30:00' };
    const ctx = { def, logic: logic(), runner, bound: { type: 'SupplyShipment', className: 'SC.Data.SupplyShipment', table: 'SC_Data.SupplyShipment' }, fields: new Set(['uid']), issueFields: new Set<string>() };
    const values = new MarkerValues(ctx as never, 'SS-1', '2026-10-15 09:30:00');
    const out = await evaluateAncestors(ctx as never, 'n7', values);
    const n3 = out.find((a) => a.nodeId === 'n3')!;
    expect(n3).toMatchObject({ value: 'B', edgeLabel: 'B · Reject', edgeTo: 'n7', confirmed: true, leadsHere: true });
    expect(values.get('node_n3')).toBe('B');
  });
});

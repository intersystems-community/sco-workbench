/**
 * Guided mode's `set_field` for the open process: the process settings by name, and the
 * tree itself, so the assistant can draw it with the user (design §15, workflow-node
 * design §3):
 *  - `nodes.<id>.text`, `nodes.<id>.kind` (if | switch | workflow | leaf);
 *  - `nodes.<id>.addBranch` (value: the new branch's label, or a Workflow option's text);
 *  - `nodes.<id>.delete` (the node and everything below it; its branch keeps an empty leaf);
 *  - `edges.<id>.label`, `edges.<id>.fallback` (true | false), `edges.<id>.remove`.
 * Every structural change answers with the ids it created, so the next fill can name them.
 * Values are untrusted (they come from the assistant), so each is checked before it lands.
 * Nothing is saved: the user reviews the canvas and clicks Save.
 */
import { isWorkflowEnabled } from '../core/features';
import type { SetFieldResult } from '../core/workbench-bridge.service';
import { LIMITS } from '../services/process.models';
import { decodeHtmlEntities } from './html-entities';
import type { ProcessEditorStore } from './editor/process-editor.store';
import type { DefinitionInput, NodeKind } from '../services/process.models';
import { addBranch, changeKind, childEdges, deleteSubtree, findNode, removeBranch, removedNodeIds, setEdgeFallback, setEdgeLabel, setNodeText, workflowOptions, type TreeEdit } from './tree-ops';

export const GUIDED_FIELDS = [
  'itemName', 'description', 'binding.impactedObjectType', 'binding.kpiName', 'poolSize', 'sqlGenerator',
  'nodes.<id>.text', 'nodes.<id>.kind', 'nodes.<id>.addBranch', 'nodes.<id>.delete',
  'edges.<id>.label', 'edges.<id>.fallback', 'edges.<id>.remove',
];

/** The kinds the assistant may give a node: Human decision only when this install offers it (WORKFLOW_ENABLED). */
const kinds = (): readonly NodeKind[] => (isWorkflowEnabled() ? ['if', 'switch', 'workflow', 'leaf'] : ['if', 'switch', 'leaf']);

/** A deployed process may be renamed or retyped: nothing changes in SCO until Update, whose plan asks about the dependencies. */
const PENDING = 'SCO keeps running the deployed one until Update; the deploy plan lists the KPIs and open issues that use it and asks whether to update them.';

export function applyGuidedField(store: ProcessEditorStore, path: string, value: unknown): SetFieldResult {
  // The model sometimes HTML-escapes its tool input ("&lt;1000"): the label grammar and the
  // canvas need the characters themselves.
  const text = decodeHtmlEntities(typeof value === 'string' ? value : value == null ? '' : String(value));
  const draft = store.draft();
  switch (path) {
    case 'itemName':
      store.patchSettings({ itemName: text });
      return store.everDeployed() ? { applied: true, detail: `Renamed in the draft. ${PENDING}` } : { applied: true };
    case 'description':
      store.patchSettings({ description: text });
      return { applied: true };
    case 'binding.impactedObjectType':
      store.patchSettings({ binding: { ...draft.binding, impactedObjectType: text } });
      return store.everDeployed()
        ? { applied: true, detail: `Type changed in the draft; every decision must be resolved again for it. ${PENDING}` }
        : { applied: true };
    case 'binding.kpiName':
      store.patchSettings({ binding: { ...draft.binding, kpiName: text } });
      return { applied: true };
    case 'poolSize': {
      const n = Number(text);
      if (!Number.isInteger(n) || n < LIMITS.poolSizeMin || n > LIMITS.poolSizeMax) {
        return { applied: false, detail: `Pool size must be a whole number from ${LIMITS.poolSizeMin} to ${LIMITS.poolSizeMax}.` };
      }
      store.patchSettings({ poolSize: n });
      return { applied: true };
    }
    case 'sqlGenerator':
      if (text !== 'mock' && text !== 'assistant') return { applied: false, detail: 'The SQL generator is "mock" or "assistant".' };
      store.patchSettings({ sqlGenerator: text });
      return { applied: true };
  }
  const node = /^nodes\.(n[1-9][0-9]*)\.(text|kind|addBranch|delete)$/.exec(path);
  if (node) {
    const [, id, field] = node as unknown as [string, string, string];
    switch (field) {
      case 'text':
        return structural(store, (d) => setNodeText(d, id, text), id);
      case 'kind': {
        const kind = text.trim().toLowerCase() as NodeKind;
        if (!kinds().includes(kind)) return { applied: false, detail: `A node's kind is one of ${kinds().join(', ')} (Start is fixed).` };
        return structural(store, (d) => changeKind(d, id, kind), id);
      }
      case 'addBranch':
        return structural(store, (d) => addBranch(d, id, text), id);
      case 'delete':
        if (!truthy(value)) return { applied: false, detail: 'Pass true to delete the node and everything below it.' };
        return structural(store, (d) => deleteSubtree(d, id), id);
    }
  }
  const edge = /^edges\.([^.]+)\.(label|fallback|remove)$/.exec(path);
  if (edge) {
    const [, id, field] = edge as unknown as [string, string, string];
    const from = draft.edges.find((e) => e.id === id)?.from;
    if (!from) return { applied: false, detail: `There is no branch ${id}. The branches are in the UI CONTEXT tree (\`branches[].edge\`).` };
    if (field === 'label') return structural(store, (d) => setEdgeLabel(d, id, text), from);
    if (field === 'fallback') return structural(store, (d) => setEdgeFallback(d, id, truthy(value)), from);
    if (!truthy(value)) return { applied: false, detail: 'Pass true to remove the branch and everything below it.' };
    return structural(store, (d) => removeBranch(d, id), from);
  }
  return { applied: false, detail: `Unknown field "${path}". Fields: ${GUIDED_FIELDS.join(', ')}.` };
}

function truthy(v: unknown): boolean {
  return v === true || v === 1 || (typeof v === 'string' && /^(true|yes|1)$/i.test(v.trim()));
}

/**
 * Apply one tree edit, then say what the node looks like now — its branches with their
 * ids and where they lead, and any nodes the edit created or removed — so the next fill
 * can name them without waiting for another turn.
 */
function structural(store: ProcessEditorStore, op: (d: DefinitionInput) => TreeEdit, nodeId: string): SetFieldResult {
  const before = store.draft();
  const err = store.edit(op);
  if (err) return { applied: false, detail: err };
  const after = store.draft();
  const created = after.nodes.filter((n) => !before.nodes.some((b) => b.id === n.id)).map((n) => n.id);
  const removed = removedNodeIds(before, after);
  const parts = [describeNode(after, nodeId)];
  if (created.length) parts.push(`New: ${created.join(', ')} (empty recommendations to fill or turn into decisions).`);
  if (removed.length) parts.push(`Removed: ${removed.join(', ')}.`);
  return { applied: true, detail: parts.join(' ') };
}

/** "n3 (switch, \"The shipment value is\"): e5 \"<1000\" → n5; e6 \"(no label)\" → n6." */
export function describeNode(tree: DefinitionInput, nodeId: string): string {
  const n = findNode(tree, nodeId);
  if (!n) return `${nodeId} no longer exists.`;
  const keys = new Map(n.kind === 'workflow' ? workflowOptions(tree, nodeId).map((o) => [o.edge.id, o.key]) : []);
  const branches = childEdges(tree, nodeId).map((e) => {
    const label = e.fallback ? 'Otherwise (fallback)' : e.label ? `"${e.label}"` : '(no label)';
    return `${e.id} ${keys.has(e.id) ? `option ${keys.get(e.id)} ` : ''}${label} → ${e.to}`;
  });
  return `${n.id} (${n.kind}${n.text ? `, "${n.text}"` : ''})${branches.length ? `: ${branches.join('; ')}` : ''}.`;
}

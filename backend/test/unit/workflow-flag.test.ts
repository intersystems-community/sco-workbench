/**
 * Human decision (Workflow) nodes are hidden unless WORKFLOW_ENABLED=1 (SC-2864: SCO supports
 * one decision per analysis today). Off by default and when unset; when off, a node of that
 * kind is a validation error, so it never deploys, and the assistant is told not to offer one.
 */
import { describe, it, expect } from 'vitest';
import { workflowEnabled } from '../../src/config/features.js';
import { validateDefinition } from '../../src/process/process-validator.js';
import { buildSystemPrompt } from '../../src/agent/system-prompt.js';
import type { ProcessDefinition } from '../../src/process/process-definition.model.js';

const withHumanDecision = {
  itemName: 'ApprovalBP',
  binding: { impactedObjectType: 'SupplyShipment' },
  poolSize: 2,
  sqlGenerator: 'mock',
  nextNodeSeq: 5,
  nodes: [
    { id: 'n1', kind: 'start', text: '' },
    { id: 'n2', kind: 'workflow', text: 'Approve expediting?' },
    { id: 'n3', kind: 'leaf', text: 'Book the air freight' },
    { id: 'n4', kind: 'leaf', text: 'Ship by truck' },
  ],
  edges: [
    { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0, fallback: false },
    { id: 'e2', from: 'n2', to: 'n3', label: 'Approve', order: 0, fallback: false },
    { id: 'e3', from: 'n2', to: 'n4', label: 'Reject', order: 1, fallback: false },
  ],
} as unknown as ProcessDefinition;

describe('WORKFLOW_ENABLED', () => {
  it('is on only with "1": unset, "0", "true", or anything else is off', () => {
    expect(workflowEnabled({ WORKFLOW_ENABLED: '1' })).toBe(true);
    expect(workflowEnabled({ WORKFLOW_ENABLED: ' 1 ' })).toBe(true);
    for (const v of [undefined, '', '0', 'true', 'yes', '2']) expect(workflowEnabled({ WORKFLOW_ENABLED: v }), String(v)).toBe(false);
  });

  it('off: a Human decision node is an error on that node, so the process never deploys', () => {
    const issues = validateDefinition(withHumanDecision, { workflowEnabled: false }).issues.filter((i) => i.code === 'WORKFLOW_DISABLED');
    expect(issues).toEqual([
      { severity: 'error', code: 'WORKFLOW_DISABLED', nodeId: 'n2', message: 'Human decision nodes are not available in this Workbench: change n2 to another kind.' },
    ]);
  });

  it('on (or not said, as in tests): no such error', () => {
    for (const opts of [{ workflowEnabled: true }, {}]) {
      expect(validateDefinition(withHumanDecision, opts).issues.map((i) => i.code)).not.toContain('WORKFLOW_DISABLED');
    }
  });

  it('off: the assistant is told there is no Human decision node here, in both modes; on: not a word', () => {
    for (const mode of ['agent', 'guided'] as const) {
      const off = buildSystemPrompt({} as never, mode);
      expect(off).toContain('## Not available in this Workbench');
      expect(off).toContain('never create one');
      const on = buildSystemPrompt({ WORKFLOW_ENABLED: '1' } as never, mode);
      expect(on).not.toContain('## Not available in this Workbench');
    }
  });

  it('is not in .env.example: internal for now', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    for (const f of ['../.env.example', '.env.example']) {
      try {
        expect(readFileSync(resolve(process.cwd(), f), 'utf8')).not.toContain('WORKFLOW_ENABLED');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
  });
});

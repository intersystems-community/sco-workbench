/**
 * The assistant sometimes HTML-escapes the text it writes into a tool call ("&lt;1000" for
 * <1000). The definition schema stores node sentences and branch labels as the characters
 * themselves, so the Switch label grammar reads them: "&lt;1000" alongside "1000-5000" was
 * read as a word, and the Switch failed as "a mix of numbers and categories".
 */
import { describe, it, expect } from 'vitest';
import { definitionInputSchema } from '../../src/process/process-definition.model.js';
import { validateDefinition } from '../../src/process/process-validator.js';

const escaped = {
  itemName: 'EarlyArrivalBP',
  binding: { impactedObjectType: 'SupplyShipment' },
  nextNodeSeq: 6,
  nodes: [
    { id: 'n1', kind: 'start', text: 'Issue on SupplyShipment' },
    { id: 'n2', kind: 'switch', text: 'The shipment quantity' },
    { id: 'n3', kind: 'leaf', text: 'Refuse the delivery &amp; tell the supplier' },
    { id: 'n4', kind: 'leaf', text: 'Route to the alternate warehouse' },
    { id: 'n5', kind: 'leaf', text: 'Ask the manager' },
  ],
  edges: [
    { id: 'n1-n2', from: 'n1', to: 'n2', label: '', order: 0, fallback: false },
    { id: 'n2-n3', from: 'n2', to: 'n3', label: '&lt;1000', order: 0, fallback: false },
    { id: 'n2-n4', from: 'n2', to: 'n4', label: '1000-5000', order: 1, fallback: false },
    { id: 'n2-n5', from: 'n2', to: 'n5', label: '&gt;5000', order: 2, fallback: false },
  ],
};

describe('a definition the assistant wrote HTML-escaped', () => {
  it('stores the labels and sentences as the characters themselves', () => {
    const d = definitionInputSchema.parse(escaped);
    expect(d.edges.map((e) => e.label)).toEqual(['', '<1000', '1000-5000', '>5000']);
    expect(d.nodes.find((n) => n.id === 'n3')!.text).toBe('Refuse the delivery & tell the supplier');
  });

  it('so the Switch reads as numbers, with no "mix" error (the escaped labels as they were do get it)', () => {
    const errors = (def: unknown) => validateDefinition(def as never).issues.filter((i) => i.severity === 'error').map((i) => i.message).join(' ');
    expect(errors({ ...escaped, layout: undefined, updatedAt: undefined, description: undefined, poolSize: 2, sqlGenerator: 'mock' })).toMatch(/not a mix/i);
    expect(errors(definitionInputSchema.parse(escaped))).not.toMatch(/not a mix/i);
  });

  it('leaves plain text alone: an ampersand, quotes, a value that only looks like an entity name', () => {
    const plain = { ...escaped, edges: escaped.edges.map((e) => (e.id === 'n2-n3' ? { ...e, label: '"AT&T, Inc"' } : e)) };
    const d = definitionInputSchema.parse(plain);
    expect(d.edges.find((e) => e.id === 'n2-n3')!.label).toBe('"AT&T, Inc"');
    expect(definitionInputSchema.parse({ ...escaped, nodes: [...escaped.nodes.slice(0, 4), { id: 'n5', kind: 'leaf', text: 'Use R&D stock; no &x here' }] }).nodes[4]!.text).toBe('Use R&D stock; no &x here');
  });
});

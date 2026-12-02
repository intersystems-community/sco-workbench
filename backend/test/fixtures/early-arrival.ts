/**
 * The design's worked example (§3.3, §9.7): EarlyArrivalBP, extended with one
 * node of each shape — set + named output (n2), scalar using that output (n8),
 * composed ANY over n2's row set (n9), template (n3), compound ALL (n11).
 * All SQL is in the backend's normalized marker form.
 */
import type { NodeLogic, NodeLogicMap, ProcessDefinition } from '../../src/process/process-definition.model.js';

export const R2 =
  'SELECT s.uid, s.estimatedTimeOfArrival, s.supplierId, s.carrierId FROM SC_Data.SupplyShipment s WHERE CAST(s.estimatedTimeOfArrival AS DATE) = CAST(:run_now AS DATE) AND s.actualTimeOfArrival IS NULL AND s.uid <> :impacted_uid';

export function earlyArrivalDefinition(over: Partial<ProcessDefinition> = {}): ProcessDefinition {
  return {
    id: '1',
    caseUid: '6f1c2a9e-0000-4000-8000-000000000001',
    itemName: 'EarlyArrivalBP',
    binding: { impactedObjectType: 'SupplyShipment' },
    poolSize: 2,
    sqlGenerator: 'mock',
    nextNodeSeq: 8,
    updatedAt: '2026-10-15T00:00:00.000Z',
    nodes: [
      { id: 'n1', kind: 'start', text: 'Issue on SupplyShipment' },
      { id: 'n2', kind: 'if', text: 'There are more shipments coming today' },
      { id: 'n3', kind: 'switch', text: 'The shipment value is' },
      { id: 'n4', kind: 'leaf', text: 'Receive the shipment as normal' },
      { id: 'n5', kind: 'leaf', text: 'Refuse delivery' },
      { id: 'n6', kind: 'leaf', text: 'Route to alternate warehouse dock' },
      { id: 'n7', kind: 'leaf', text: 'Halt competing deliveries' },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0 },
      { id: 'e2', from: 'n2', to: 'n4', label: 'No', order: 0 },
      { id: 'e3', from: 'n2', to: 'n3', label: 'Yes', order: 1 },
      { id: 'e4', from: 'n3', to: 'n5', label: '<1000', order: 0 },
      { id: 'e5', from: 'n3', to: 'n6', label: '1000-5000', order: 1 },
      { id: 'e6', from: 'n3', to: 'n7', label: '>5000', order: 2 },
    ],
    ...over,
  };
}

const at = '2026-10-15T09:30:00.000Z';

function logic(over: Partial<NodeLogic> & Pick<NodeLogic, 'nodeId' | 'variableName' | 'answerType' | 'query'>): NodeLogic {
  return {
    logicHash: 'h',
    pathHash: 'p',
    interpretation: '',
    question: '',
    source: { by: 'mock', generatedAt: at },
    confirmedAt: at,
    ...over,
  };
}

export function earlyArrivalLogic(): NodeLogicMap {
  return {
    n2: logic({
      nodeId: 'n2',
      label: 'More shipments coming today?',
      variableName: 'moreShipmentsToday',
      answerType: 'boolean',
      question: 'Besides this shipment, which inbound SupplyShipments are due to arrive today and have not arrived yet?',
      query: {
        shape: 'set',
        rowSet: R2,
        key: 'uid',
        aggregate: { fn: 'exists' },
        orderBy: [{ column: 'estimatedTimeOfArrival', dir: 'asc' }],
        answer: `SELECT CASE WHEN EXISTS (${R2}) THEN 1 ELSE 0 END AS answer`,
      },
      evidence: `SELECT TOP 10 wbr.* FROM (${R2}) wbr ORDER BY wbr.estimatedTimeOfArrival, wbr.uid`,
    }),
    n3: logic({
      nodeId: 'n3',
      label: 'Shipment value',
      variableName: 'shipmentValue',
      answerType: 'number',
      question: "What is this shipment's shipping cost?",
      query: { shape: 'template', field: 'shippingCost', answer: 'SELECT shippingCost AS answer FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid' },
      source: { by: 'template', generatedAt: at },
    }),
  };
}

/** §9.7: n2 Yes → n8 (that shipment's carrier preferred?) → Yes n9 (any of those from the same supplier?) / No n11 (compound). */
export function extendedDefinition(): ProcessDefinition {
  const base = earlyArrivalDefinition();
  return {
    ...base,
    nextNodeSeq: 14,
    nodes: [
      ...base.nodes,
      { id: 'n8', kind: 'if', text: "That shipment's carrier is a preferred carrier" },
      { id: 'n9', kind: 'if', text: 'Any of those shipments comes from the same supplier as this one' },
      { id: 'n10', kind: 'leaf', text: "Consolidate with the supplier's other shipment" },
      { id: 'n11', kind: 'if', text: 'The supplier was late more than twice this month and the shipping cost is over 1000' },
      { id: 'n12', kind: 'leaf', text: 'Refuse delivery and notify the supplier' },
      { id: 'n13', kind: 'leaf', text: 'Route to alternate warehouse dock' },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0 },
      { id: 'e2', from: 'n2', to: 'n4', label: 'No', order: 0 },
      { id: 'e3', from: 'n2', to: 'n8', label: 'Yes', order: 1 },
      { id: 'e7', from: 'n8', to: 'n9', label: 'Yes', order: 0 },
      { id: 'e8', from: 'n8', to: 'n11', label: 'No', order: 1 },
      { id: 'e9', from: 'n9', to: 'n10', label: 'Yes', order: 0 },
      { id: 'e10', from: 'n9', to: 'n3', label: 'No', order: 1 },
      { id: 'e4', from: 'n3', to: 'n5', label: '<1000', order: 0 },
      { id: 'e5', from: 'n3', to: 'n6', label: '1000-5000', order: 1 },
      { id: 'e6', from: 'n3', to: 'n7', label: '>5000', order: 2 },
      { id: 'e11', from: 'n11', to: 'n12', label: 'Yes', order: 0 },
      { id: 'e12', from: 'n11', to: 'n13', label: 'No', order: 1 },
    ],
  };
}

const PER9 =
  'SELECT CASE WHEN o.supplierId = t.supplierId THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment o, SC_Data.SupplyShipment t WHERE o.uid = :record_uid AND t.uid = :impacted_uid';
const R11 =
  'SELECT o.uid, o.committedTimeOfArrival, o.actualTimeOfArrival FROM SC_Data.SupplyShipment o JOIN SC_Data.SupplyShipment t ON t.supplierId = o.supplierId WHERE t.uid = :impacted_uid AND o.actualTimeOfArrival > o.committedTimeOfArrival AND YEAR(o.actualTimeOfArrival) = YEAR(:run_now) AND MONTH(o.actualTimeOfArrival) = MONTH(:run_now)';

export function extendedLogic(): NodeLogicMap {
  const base = earlyArrivalLogic();
  return {
    ...base,
    n2: {
      ...base.n2!,
      outputs: [
        {
          name: 'earliestOtherShipmentUid',
          type: 'string',
          orderBy: [{ column: 'estimatedTimeOfArrival', dir: 'asc' }],
          sql: `SELECT TOP 1 wbr.uid AS "value" FROM (${R2}) wbr ORDER BY wbr.estimatedTimeOfArrival, wbr.uid`,
        },
      ],
    },
    n8: logic({
      nodeId: 'n8',
      label: 'That shipment’s carrier is preferred?',
      variableName: 'carrierPreferred',
      answerType: 'boolean',
      refersTo: ['n2'],
      query: {
        shape: 'scalar',
        answer:
          "SELECT CASE WHEN c.type = 'Contract' THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment s JOIN SC_Data.Carrier c ON c.uid = s.carrierId WHERE s.uid = :out_n2_earliestOtherShipmentUid",
      },
    }),
    n9: logic({
      nodeId: 'n9',
      label: 'Any of those from the same supplier?',
      variableName: 'sameSupplierShipment',
      answerType: 'boolean',
      refersTo: ['n2'],
      query: {
        shape: 'composed',
        over: 'n2',
        perRecord: PER9,
        quantifier: 'any',
        answer: `SELECT CASE WHEN EXISTS (SELECT 1 FROM (${R2}) wbr WHERE (SELECT CASE WHEN o.supplierId = t.supplierId THEN 1 ELSE 0 END FROM SC_Data.SupplyShipment o, SC_Data.SupplyShipment t WHERE o.uid = wbr.uid AND t.uid = :impacted_uid) = 1) THEN 1 ELSE 0 END AS answer`,
      },
    }),
    n11: logic({
      nodeId: 'n11',
      label: 'Supplier often late and costly?',
      variableName: 'lateAndCostly',
      answerType: 'boolean',
      query: {
        shape: 'compound',
        combine: 'ALL',
        clauses: [
          {
            text: 'The supplier was late more than twice this month',
            query: {
              shape: 'set',
              rowSet: R11,
              key: 'uid',
              aggregate: { fn: 'count', op: '>', value: 2 },
              answer: `SELECT CASE WHEN (SELECT COUNT(*) FROM (${R11}) wbr) > 2 THEN 1 ELSE 0 END AS answer`,
            },
          },
          {
            text: 'The shipping cost is over 1000',
            query: {
              shape: 'scalar',
              answer: 'SELECT CASE WHEN shippingCost > 1000 THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid',
            },
          },
        ],
      },
    }),
  };
}

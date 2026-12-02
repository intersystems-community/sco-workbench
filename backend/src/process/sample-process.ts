/**
 * The sample business process every Workbench starts with: a realistic SOP for a
 * late inbound supply shipment that uses every part of the model, so a new user
 * can open it, preview each decision, deploy it and run it from the Test tab.
 *
 *   n2  Switch · template · label    the shipment's status (Delivered / Shipped / a fallback branch)
 *   n4  Switch · scalar · number     days past the committed arrival (:impacted_<field>, :run_now)
 *   n8  If · set · EXISTS            other overdue shipments from the supplier, with a named output
 *   n9  Switch · scalar · label      the supplier's type (a list label and a fallback branch)
 *   n10 If · composed · ALL          all of n8's shipments use this carrier (:record_uid)
 *   n15 If · compound "1 AND (2 OR 3)"  issue severity (:issue_<field>), strategic supplier,
 *                                    more than 2 open purchase orders (set · COUNT > 2)
 *   n17 If · scalar                  is n8's most overdue shipment later than this one
 *                                    (:out_<node>_<name>, :node_<node>)
 *
 * The logic is built with the same derivations the pipeline uses (derive.ts), so
 * it is exactly what generating and confirming each node would store. It only
 * reads fields the SCO sample data fills: status, committedTimeOfArrival,
 * deliveredDateTime, supplierId, carrierId; Supplier.type; PurchaseOrder.orderStatus.
 */
import type { CompoundClause, NodeLogic, NodeLogicMap, OrderSpec, ProcessDefinition, SimpleQuery } from './process-definition.model.js';
import { composeAnswer, composeEvidence, deriveSetAnswer, deriveSetEvidence, templateAnswer } from './sql/derive.js';
import { addNamedOutput } from './sql/pipeline.js';
import { computeLogicHash, computePathHash } from './staleness.js';

export const SAMPLE_ITEM_NAME = 'ExampleLateSupplyShipment';
/** The sample's name before it joined the intro's examples: a Workbench renames its copy (refreshBuiltIns). */
export const LEGACY_SAMPLE_ITEM_NAME = 'SampleLateSupplyShipment';

const SHIPMENT_TABLE = 'SC_Data.SupplyShipment';

/** The canvas, as the editor would save it (the service assigns id, caseUid, updatedAt). */
export function sampleDefinitionInput(): Omit<ProcessDefinition, 'id' | 'caseUid' | 'updatedAt'> {
  return {
    itemName: SAMPLE_ITEM_NAME,
    description:
      "Sample SOP for a late inbound supply shipment: checks the status and how overdue it is, looks at the supplier's other overdue shipments, carrier and open orders, and recommends who to contact. Open, preview, deploy and try it from the Test tab.",
    binding: { impactedObjectType: 'SupplyShipment' },
    poolSize: 2,
    sqlGenerator: 'mock',
    nextNodeSeq: 20,
    nodes: [
      { id: 'n1', kind: 'start', text: 'Issue on SupplyShipment' },
      { id: 'n2', kind: 'switch', text: "The shipment's status is" },
      { id: 'n3', kind: 'leaf', text: 'Close the issue: the shipment has already been delivered.' },
      { id: 'n5', kind: 'leaf', text: 'Ask the carrier to confirm where the shipment is, then run the analysis again.' },
      { id: 'n4', kind: 'switch', text: 'The number of days the shipment is past its committed arrival' },
      { id: 'n6', kind: 'leaf', text: 'No action yet: the shipment is not past its committed arrival.' },
      { id: 'n7', kind: 'leaf', text: 'Ask the carrier for a new ETA and check again tomorrow.' },
      { id: 'n8', kind: 'if', text: 'Other shipments from the same supplier are also overdue' },
      { id: 'n9', kind: 'switch', text: "The supplier's type is" },
      { id: 'n11', kind: 'leaf', text: "Call the supplier's account manager and agree a recovery date today." },
      { id: 'n12', kind: 'leaf', text: 'Email the supplier for a confirmed ship date within 24 hours.' },
      { id: 'n13', kind: 'leaf', text: 'Source the open quantity from an alternative supplier.' },
      { id: 'n10', kind: 'if', text: 'All of those overdue shipments travel with the same carrier as this one' },
      { id: 'n14', kind: 'leaf', text: "Open a service claim with the carrier covering all of the supplier's overdue shipments." },
      {
        id: 'n15',
        kind: 'if',
        text: 'The issue is high severity, and the supplier is strategic or has more than 2 open purchase orders',
      },
      { id: 'n16', kind: 'leaf', text: 'Start a supplier recovery plan with the sourcing lead and expedite the most overdue shipment.' },
      { id: 'n17', kind: 'if', text: "The supplier's most overdue shipment is more overdue than this one" },
      { id: 'n18', kind: 'leaf', text: "Expedite the supplier's most overdue shipment first, then follow up on this one." },
      { id: 'n19', kind: 'leaf', text: 'Expedite this shipment, and ask the supplier for recovery dates for the others.' },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0 },
      { id: 'e2', from: 'n2', to: 'n3', label: 'Delivered', order: 0 },
      { id: 'e3', from: 'n2', to: 'n4', label: 'Shipped', order: 1 },
      { id: 'e4', from: 'n2', to: 'n5', label: 'Otherwise', order: 2, fallback: true },
      { id: 'e5', from: 'n4', to: 'n6', label: '<1', order: 0 },
      { id: 'e6', from: 'n4', to: 'n7', label: '1-3', order: 1 },
      { id: 'e7', from: 'n4', to: 'n8', label: '>3', order: 2 },
      { id: 'e8', from: 'n8', to: 'n10', label: 'Yes', order: 0 },
      { id: 'e9', from: 'n8', to: 'n9', label: 'No', order: 1 },
      { id: 'e10', from: 'n9', to: 'n11', label: 'strategic', order: 0 },
      { id: 'e11', from: 'n9', to: 'n12', label: 'tactical, operational', order: 1 },
      { id: 'e12', from: 'n9', to: 'n13', label: 'Otherwise', order: 2, fallback: true },
      { id: 'e13', from: 'n10', to: 'n14', label: 'Yes', order: 0 },
      { id: 'e14', from: 'n10', to: 'n15', label: 'No', order: 1 },
      { id: 'e15', from: 'n15', to: 'n16', label: 'Yes', order: 0 },
      { id: 'e16', from: 'n15', to: 'n17', label: 'No', order: 1 },
      { id: 'e17', from: 'n17', to: 'n18', label: 'Yes', order: 0 },
      { id: 'e18', from: 'n17', to: 'n19', label: 'No', order: 1 },
    ],
  };
}

/** n8: the supplier's other shipments that are not delivered and past their committed arrival. */
export const SAMPLE_OVERDUE_ROW_SET =
  'SELECT o.uid, o.committedTimeOfArrival, o.carrierId FROM SC_Data.SupplyShipment o JOIN SC_Data.SupplyShipment t ON t.supplierId = o.supplierId ' +
  'WHERE t.uid = :impacted_uid AND o.uid <> :impacted_uid AND o.deliveredDateTime IS NULL AND o.committedTimeOfArrival < :run_now';

const SAME_CARRIER =
  'SELECT CASE WHEN o.carrierId = t.carrierId THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment o, SC_Data.SupplyShipment t ' +
  'WHERE o.uid = :record_uid AND t.uid = :impacted_uid';

const SUPPLIER_TYPE =
  'SELECT su.type AS answer FROM SC_Data.SupplyShipment s JOIN SC_Data.Supplier su ON su.uid = s.supplierId WHERE s.uid = :impacted_uid';

const OPEN_ORDERS =
  'SELECT p.uid, p.orderStatus, p.orderValue FROM SC_Data.PurchaseOrder p JOIN SC_Data.SupplyShipment s ON s.supplierId = p.supplierId ' +
  "WHERE s.uid = :impacted_uid AND p.orderStatus IN ('Open', 'PartialShip')";

const BY_COMMITTED: OrderSpec[] = [{ column: 'committedTimeOfArrival', dir: 'asc' }];

function setQuery(rowSet: string, aggregate: Extract<SimpleQuery, { shape: 'set' }>['aggregate'], orderBy?: OrderSpec[]): SimpleQuery {
  return { shape: 'set', rowSet, key: 'uid', aggregate, ...(orderBy ? { orderBy } : {}), answer: deriveSetAnswer(rowSet, aggregate) };
}

type Draft = Omit<NodeLogic, 'logicHash' | 'pathHash' | 'source' | 'confirmedAt'>;

/** The decisions, top-down (every node after the decisions it depends on). */
function sampleDrafts(): Draft[] {
  const overdue = setQuery(SAMPLE_OVERDUE_ROW_SET, { fn: 'exists' }, BY_COMMITTED);
  const n8: Draft = {
    nodeId: 'n8',
    label: 'Other overdue shipments from the supplier?',
    variableName: 'otherOverdueShipments',
    answerType: 'boolean',
    question:
      'Which other SupplyShipments from the same supplier as this shipment have not been delivered and are past their committed time of arrival?',
    interpretation: 'Yes when the supplier has at least one other undelivered shipment whose committed arrival has passed.',
    query: overdue,
    evidence: deriveSetEvidence(SAMPLE_OVERDUE_ROW_SET, BY_COMMITTED),
  };
  const clauses: CompoundClause[] = [
    {
      text: 'The issue is high severity',
      query: { shape: 'scalar', answer: 'SELECT CASE WHEN :issue_severity >= 3 THEN 1 ELSE 0 END AS answer' },
    },
    {
      text: 'The supplier is strategic',
      query: {
        shape: 'scalar',
        answer:
          "SELECT CASE WHEN su.type = 'strategic' THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment s JOIN SC_Data.Supplier su ON su.uid = s.supplierId WHERE s.uid = :impacted_uid",
      },
    },
    { text: 'The supplier has more than 2 open purchase orders', query: setQuery(OPEN_ORDERS, { fn: 'count', op: '>', value: 2 }) },
  ];
  return [
    {
      nodeId: 'n2',
      label: 'Shipment status',
      variableName: 'shipmentStatus',
      answerType: 'label',
      labels: ['Delivered', 'Shipped'],
      anyLabel: true,
      question: 'What is the status of this shipment?',
      interpretation: "Reads the shipment's status field.",
      query: { shape: 'template', field: 'status', answer: templateAnswer(SHIPMENT_TABLE, 'status') },
    },
    {
      nodeId: 'n4',
      label: 'Days past committed arrival',
      variableName: 'daysOverdue',
      answerType: 'number',
      question: "How many days have passed since this shipment's committed time of arrival?",
      interpretation: 'Whole days from the committed arrival to now; negative while it is not due yet.',
      query: { shape: 'scalar', answer: "SELECT DATEDIFF('dd', :impacted_committedTimeOfArrival, :run_now) AS answer" },
    },
    n8,
    {
      nodeId: 'n9',
      label: 'Supplier type',
      variableName: 'supplierType',
      answerType: 'label',
      labels: ['strategic', 'tactical', 'operational'],
      anyLabel: true,
      question: "What is the type of this shipment's supplier?",
      interpretation: "The supplier's type: strategic, tactical, operational or commodity.",
      query: { shape: 'scalar', answer: SUPPLIER_TYPE },
    },
    {
      nodeId: 'n10',
      label: 'All on the same carrier?',
      variableName: 'sameCarrierForAll',
      answerType: 'boolean',
      refersTo: ['n8'],
      question: 'Do all of those overdue shipments use the same carrier as this shipment?',
      interpretation: "Yes when every one of the supplier's other overdue shipments has this shipment's carrier.",
      query: { shape: 'composed', over: 'n8', perRecord: SAME_CARRIER, quantifier: 'all', answer: composeAnswer(SAMPLE_OVERDUE_ROW_SET, SAME_CARRIER, 'all') },
      evidence: composeEvidence(SAMPLE_OVERDUE_ROW_SET, SAME_CARRIER, BY_COMMITTED, 'sameCarrier'),
    },
    {
      nodeId: 'n15',
      label: 'Recovery plan needed?',
      variableName: 'needsRecoveryPlan',
      answerType: 'boolean',
      question: 'Is the issue high severity, and is the supplier strategic or does it have more than 2 open purchase orders?',
      interpretation: 'Severity 3 or more, and either a strategic supplier or more than 2 Open/PartialShip purchase orders.',
      query: { shape: 'compound', combine: '1 AND (2 OR 3)', clauses },
    },
    {
      nodeId: 'n17',
      label: 'Another shipment more overdue?',
      variableName: 'otherMoreOverdue',
      answerType: 'boolean',
      refersTo: ['n4', 'n8'],
      question: "Is the supplier's most overdue other shipment further past its committed arrival than this one?",
      interpretation: "Compares the days overdue of n8's most overdue shipment with this shipment's days overdue (n4).",
      query: {
        shape: 'scalar',
        answer:
          "SELECT CASE WHEN DATEDIFF('dd', committedTimeOfArrival, :run_now) > :node_n4 THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment WHERE uid = :out_n8_mostOverdueShipmentUid",
      },
    },
  ];
}

/**
 * The confirmed logic for a saved sample definition: hashes computed against that
 * definition, top-down, exactly as confirming each node in turn would.
 */
export function sampleLogic(def: ProcessDefinition, confirmedAt = new Date().toISOString()): NodeLogicMap {
  let logic: NodeLogicMap = {};
  for (const draft of sampleDrafts()) {
    const base: NodeLogic = {
      ...draft,
      source: { by: draft.query.shape === 'template' ? 'template' : 'manual', generatedAt: confirmedAt },
      logicHash: computeLogicHash(def, draft.nodeId),
      pathHash: computePathHash(def, logic, draft.nodeId),
      confirmedAt,
    };
    const confirmed =
      draft.nodeId === 'n8' ? addNamedOutput(base, { name: 'mostOverdueShipmentUid', type: 'string', orderBy: BY_COMMITTED }) : base;
    logic = { ...logic, [draft.nodeId]: confirmed };
  }
  return logic;
}

/**
 * The Business Processes intro's three examples ("from SOP to action") as read-only built-in
 * business processes, like the sample (sample-process.ts): the SOP's steps as If / Switch /
 * Recommendation nodes, every decision with tested SQL, ready to deploy. "Ask the planner /
 * buyer" are recommendations here, not Human decision nodes, so the trees stay valid while
 * those are off (WORKFLOW_ENABLED).
 *
 * The SQL reads SCO's data model only, and says its assumptions in each interpretation: a key
 * customer is Customer.type 'key'; a shipment's parts are BOM components (BOM.itemId) of the
 * products made by open production orders (MfgOrder); the preferred supplier is the product's
 * contracted one (ProductSupplier.hasContract), its lead time in days.
 */
import type { NodeLogic, NodeLogicMap, ProcessDefinition, SimpleQuery } from './process-definition.model.js';
import { deriveSetAnswer, deriveSetEvidence } from './sql/derive.js';
import { computeLogicHash, computePathHash } from './staleness.js';

export type ExampleKey = 'late-sales-order' | 'supplier-delay' | 'low-inventory';

type ExampleDefinition = Omit<ProcessDefinition, 'id' | 'caseUid' | 'updatedAt'>;

const NOTE = 'An example from the Business Processes intro: open a conditional node to see its SQL, deploy it and try it from the Test tab.';

const yesNo = (id: number, from: string, yes: string, no: string) => [
  { id: `e${id}`, from, to: yes, label: 'Yes', order: 0, fallback: false },
  { id: `e${id + 1}`, from, to: no, label: 'No', order: 1, fallback: false },
];

export const EXAMPLE_PROCESSES: Record<ExampleKey, () => ExampleDefinition> = {
  // "If an order for a key customer will ship late, check whether another plant can fill it.
  //  Compare cost and delivery date, and ask the planner to approve."
  'late-sales-order': () => ({
    itemName: 'ExampleLateSalesOrder',
    description: `Late sales order: for a key customer, checks whether another plant can fill the order, compares cost and delivery date, and recommends one option for the planner to approve. ${NOTE}`,
    binding: { impactedObjectType: 'SalesOrder' },
    poolSize: 2,
    sqlGenerator: 'assistant',
    nextNodeSeq: 9,
    nodes: [
      { id: 'n1', kind: 'start', text: 'Issue on SalesOrder' },
      { id: 'n2', kind: 'if', text: 'The order is for a key customer' },
      { id: 'n3', kind: 'leaf', text: 'Ship from the current plant as soon as it can, and tell the customer the new date.' },
      { id: 'n4', kind: 'if', text: 'Another plant has enough stock to fill the order' },
      { id: 'n5', kind: 'leaf', text: 'Wait and expedite shipping from the current plant; ask the planner to approve the expedite cost.' },
      { id: 'n6', kind: 'switch', text: "The number of days the order's committed delivery is later than the customer requested" },
      { id: 'n7', kind: 'leaf', text: 'Recommended: move the order to the other plant; ask the planner to approve the move.' },
      { id: 'n8', kind: 'leaf', text: 'Recommended: wait and expedite shipping; ask the planner to approve the expedite cost.' },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0, fallback: false },
      ...yesNo(2, 'n2', 'n4', 'n3'),
      ...yesNo(4, 'n4', 'n6', 'n5'),
      { id: 'e6', from: 'n6', to: 'n8', label: '<=3', order: 0, fallback: false },
      { id: 'e7', from: 'n6', to: 'n7', label: '>3', order: 1, fallback: false },
    ],
  }),

  // "If a supplier confirms a delay, find the production orders that depend on it. Treat any
  //  order that puts a customer delivery at risk as high priority and source it from a backup supplier."
  'supplier-delay': () => ({
    itemName: 'ExampleSupplierDelay',
    description: `Supplier delay: finds the production orders that depend on a delayed supply shipment, and sources the ones that put a customer delivery at risk from a backup supplier, as high priority. ${NOTE}`,
    binding: { impactedObjectType: 'SupplyShipment' },
    poolSize: 2,
    sqlGenerator: 'assistant',
    nextNodeSeq: 9,
    nodes: [
      { id: 'n1', kind: 'start', text: 'Issue on SupplyShipment' },
      { id: 'n2', kind: 'switch', text: 'The number of days the shipment is delayed' },
      { id: 'n3', kind: 'leaf', text: 'Absorb the delay: move the dependent production orders to the new arrival date.' },
      { id: 'n4', kind: 'if', text: 'Production orders depend on the parts in this shipment' },
      { id: 'n5', kind: 'leaf', text: 'No production impact: track the new arrival date.' },
      { id: 'n6', kind: 'if', text: 'One of those production orders puts a customer delivery at risk' },
      { id: 'n7', kind: 'leaf', text: 'High priority: source the parts from the backup supplier for the at-risk orders.' },
      { id: 'n8', kind: 'leaf', text: 'Reschedule the dependent production orders to the new arrival date.' },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0, fallback: false },
      { id: 'e2', from: 'n2', to: 'n3', label: '<3', order: 0, fallback: false },
      { id: 'e3', from: 'n2', to: 'n4', label: '>=3', order: 1, fallback: false },
      ...yesNo(4, 'n4', 'n6', 'n5'),
      ...yesNo(6, 'n6', 'n7', 'n8'),
    ],
  }),

  // "If stock falls below safety level, reorder from the preferred supplier. If that supplier
  //  can't deliver in time, escalate to the buyer."
  'low-inventory': () => ({
    itemName: 'ExampleLowInventory',
    description: `Low inventory: below the safety level, reorders from the preferred supplier, and escalates to the buyer only when that supplier can't deliver in time. ${NOTE}`,
    binding: { impactedObjectType: 'ProductInventory' },
    poolSize: 2,
    sqlGenerator: 'assistant',
    nextNodeSeq: 7,
    nodes: [
      { id: 'n1', kind: 'start', text: 'Issue on ProductInventory' },
      { id: 'n2', kind: 'if', text: 'The stock on hand is below its safety level' },
      { id: 'n3', kind: 'leaf', text: 'No action: stock is at or above its safety level.' },
      { id: 'n4', kind: 'if', text: 'The preferred supplier can deliver before the stock runs out' },
      { id: 'n5', kind: 'leaf', text: 'Reorder from the preferred supplier.' },
      { id: 'n6', kind: 'leaf', text: "Escalate to the buyer: the preferred supplier can't deliver in time." },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', label: '', order: 0, fallback: false },
      ...yesNo(2, 'n2', 'n4', 'n3'),
      ...yesNo(4, 'n4', 'n5', 'n6'),
    ],
  }),
};

export const EXAMPLE_KEYS = Object.keys(EXAMPLE_PROCESSES) as ExampleKey[];

/** Bump when an example's tree or SQL changes: a Workbench brings its never-deployed copies up to date on start. */
export const EXAMPLES_VERSION = 2;

// ── The tested SQL of each example's decisions ──────────────────────────

type Draft = Omit<NodeLogic, 'logicHash' | 'pathHash' | 'source' | 'confirmedAt'>;

function setQuery(rowSet: string): SimpleQuery {
  return { shape: 'set', rowSet, key: 'uid', aggregate: { fn: 'exists' }, answer: deriveSetAnswer(rowSet, { fn: 'exists' }) };
}

/** The open production orders that need a part this shipment brings (BOM component = a shipment line's product). */
const DEPENDENT_ORDERS =
  'SELECT m.uid, m.productId, m.plannedStartDate, m.salesOrderId FROM SC_Data.MfgOrder m JOIN SC_Data.BOM b ON b.productId = m.productId ' +
  'JOIN SC_Data.SupplyShipmentLine sl ON sl.productId = b.itemId WHERE sl.supplyShipmentId = :impacted_uid AND m.actualEndDate IS NULL';

/** …of those, the ones whose sales order is committed before the shipment's new arrival. */
const AT_RISK_ORDERS =
  'SELECT m.uid, m.salesOrderId, so.committedDeliveryDate FROM SC_Data.MfgOrder m JOIN SC_Data.BOM b ON b.productId = m.productId ' +
  'JOIN SC_Data.SupplyShipmentLine sl ON sl.productId = b.itemId JOIN SC_Data.SalesOrder so ON so.uid = m.salesOrderId ' +
  'JOIN SC_Data.SupplyShipment s ON s.uid = sl.supplyShipmentId WHERE sl.supplyShipmentId = :impacted_uid AND m.actualEndDate IS NULL ' +
  'AND so.committedDeliveryDate < COALESCE(s.updatedEta, s.estimatedTimeOfArrival)';

/** Plants with enough unreserved stock of one of the order's products to fill its line. */
const PLANTS_WITH_STOCK =
  'SELECT i.uid, i.siteLocationId, i.productId, i.quantity FROM SC_Data.ProductInventory i JOIN SC_Data.SalesOrderLine l ON l.productId = i.productId ' +
  "JOIN SC_Data.Location loc ON loc.uid = i.siteLocationId WHERE l.salesOrderId = :impacted_uid AND loc.type = 'Plant' " +
  'AND (i.quantity - COALESCE(i.quantityReserved, 0)) >= l.quantity';

/** The inventory record with its threshold (same product and site). */
const WITH_THRESHOLD =
  'FROM SC_Data.ProductInventory i JOIN SC_Data.InventoryThreshold t ON t.productId = i.productId AND t.siteLocationId = i.siteLocationId WHERE i.uid = :impacted_uid';

const DRAFTS: Record<ExampleKey, Draft[]> = {
  'late-sales-order': [
    {
      nodeId: 'n2',
      label: 'Key customer?',
      variableName: 'keyCustomer',
      answerType: 'boolean',
      question: "Is this sales order's customer a key customer?",
      interpretation: "Yes when the order's customer has the type 'key'.",
      query: {
        shape: 'scalar',
        answer: "SELECT CASE WHEN c.type = 'key' THEN 1 ELSE 0 END AS answer FROM SC_Data.SalesOrder o JOIN SC_Data.Customer c ON c.uid = o.customerId WHERE o.uid = :impacted_uid",
      },
    },
    {
      nodeId: 'n4',
      label: 'Another plant has stock?',
      variableName: 'plantWithStock',
      answerType: 'boolean',
      question: "Which plants hold enough unreserved stock of one of this order's products to fill its line?",
      interpretation: "Yes when a plant (a Location of type 'Plant') holds enough unreserved stock of one of the order's products to fill that line.",
      query: setQuery(PLANTS_WITH_STOCK),
      evidence: deriveSetEvidence(PLANTS_WITH_STOCK),
    },
    {
      nodeId: 'n6',
      label: 'Days later than requested',
      variableName: 'daysLateVsRequested',
      answerType: 'number',
      question: "How many days after the customer's requested delivery date is this order's committed delivery date?",
      interpretation: 'Whole days from the requested delivery date to the committed one; 0 or less when it is on time.',
      query: { shape: 'scalar', answer: "SELECT DATEDIFF('dd', requestedDeliveryDate, committedDeliveryDate) AS answer FROM SC_Data.SalesOrder WHERE uid = :impacted_uid" },
    },
  ],
  'supplier-delay': [
    {
      nodeId: 'n2',
      label: 'Days delayed',
      variableName: 'daysDelayed',
      answerType: 'number',
      question: "How many days after this shipment's committed arrival is its newest arrival estimate?",
      interpretation: 'Whole days from the committed arrival to the newest estimate (the updated ETA, else the estimated arrival).',
      query: {
        shape: 'scalar',
        answer: "SELECT DATEDIFF('dd', committedTimeOfArrival, COALESCE(updatedEta, estimatedTimeOfArrival)) AS answer FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid",
      },
    },
    {
      nodeId: 'n4',
      label: 'Production orders depend on it?',
      variableName: 'dependentOrders',
      answerType: 'boolean',
      question: 'Which open production orders make a product that needs a part this shipment brings?',
      interpretation: "Yes when an unfinished production order's product has a BOM component that is one of this shipment's line products.",
      query: setQuery(DEPENDENT_ORDERS),
      evidence: deriveSetEvidence(DEPENDENT_ORDERS),
    },
    {
      nodeId: 'n6',
      label: 'A customer delivery at risk?',
      variableName: 'customerAtRisk',
      answerType: 'boolean',
      question: "Which of those production orders serve a sales order committed for delivery before this shipment's newest arrival estimate?",
      interpretation: "Yes when one of those production orders serves a sales order whose committed delivery is before the shipment's newest arrival estimate.",
      query: setQuery(AT_RISK_ORDERS),
      evidence: deriveSetEvidence(AT_RISK_ORDERS),
    },
  ],
  'low-inventory': [
    {
      nodeId: 'n2',
      label: 'Below safety level?',
      variableName: 'belowSafetyStock',
      answerType: 'boolean',
      question: "Is this inventory's unreserved quantity below the safety stock set for its product and site?",
      interpretation: "Yes when the quantity on hand minus the reserved quantity is below the threshold's safety stock for the same product and site.",
      query: { shape: 'scalar', answer: `SELECT CASE WHEN (i.quantity - COALESCE(i.quantityReserved, 0)) < t.safetyStock THEN 1 ELSE 0 END AS answer ${WITH_THRESHOLD}` },
    },
    {
      nodeId: 'n4',
      label: 'Preferred supplier in time?',
      variableName: 'preferredSupplierInTime',
      answerType: 'boolean',
      question: "Can this product's contracted supplier deliver within the days of supply left at the safety level?",
      interpretation: "Yes when a contracted supplier of the product (ProductSupplier.hasContract) has a lead time, in days, no longer than the threshold's lower days of supply.",
      query: {
        shape: 'scalar',
        answer:
          'SELECT CASE WHEN EXISTS (SELECT 1 FROM SC_Data.ProductSupplier ps WHERE ps.productId = i.productId AND ps.hasContract = 1 AND ps.leadTime <= t.daysOfSupplyLowerThreshold) ' +
          `THEN 1 ELSE 0 END AS answer ${WITH_THRESHOLD}`,
      },
    },
  ],
};

/** An example's tested logic for its saved definition: hashes against it, top-down, as confirming each node would. */
export function exampleLogic(key: ExampleKey, def: ProcessDefinition, confirmedAt = new Date().toISOString()): NodeLogicMap {
  let logic: NodeLogicMap = {};
  for (const draft of DRAFTS[key]) {
    const confirmed: NodeLogic = {
      ...draft,
      source: { by: 'manual', generatedAt: confirmedAt },
      logicHash: computeLogicHash(def, draft.nodeId),
      pathHash: computePathHash(def, logic, draft.nodeId),
      confirmedAt,
    };
    logic = { ...logic, [draft.nodeId]: confirmed };
  }
  return logic;
}

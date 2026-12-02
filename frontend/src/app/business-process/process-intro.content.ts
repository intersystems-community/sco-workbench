/**
 * Content of the Business Processes intro (shown until a process is opened):
 * the built-in example processes the "How to Use" section links to, and the
 * step-by-step tutorial on the InterSystems Developer Community. Static data only.
 */

/** A read-only example decision tree (POST /api/processes/examples/:key). */
export type ExampleKey = 'late-sales-order' | 'supplier-delay' | 'low-inventory';

/** The shipped sample process (POST /api/processes/sample), opened from the intro like the examples. */
export const SAMPLE_KEY = 'late-supply-shipment';
/** The sample's production item name (backend sample-process.ts SAMPLE_ITEM_NAME). */
export const SAMPLE_ITEM_NAME = 'ExampleLateSupplyShipment';

/** Every built-in business process the intro can open. */
export type BuiltInKey = typeof SAMPLE_KEY | ExampleKey;

export interface BuiltInExample {
  key: BuiltInKey;
  icon: string;
  title: string;
  desc: string;
}

/** The sample first: it is the one every Workbench starts with, and uses every kind of decision. */
export const BUILT_IN_EXAMPLES: BuiltInExample[] = [
  {
    key: SAMPLE_KEY,
    icon: '🚛',
    title: 'Late supply shipment',
    desc: "An inbound shipment is late. Checks its status and how overdue it is, looks at the supplier's other late shipments, the carrier and open purchase orders, and recommends who to contact.",
  },
  {
    key: 'late-sales-order',
    icon: '🚚',
    title: 'Late sales order',
    desc: "A key customer's order will ship late. Checks whether another plant can fill it, compares cost and delivery date, and recommends one option for the planner to approve.",
  },
  {
    key: 'supplier-delay',
    icon: '🏭',
    title: 'Supplier delay',
    desc: 'A supplier confirms a delay. Finds the production orders that depend on it, and sources the ones that put a customer delivery at risk from a backup supplier.',
  },
  {
    key: 'low-inventory',
    icon: '📦',
    title: 'Low inventory',
    desc: "Stock falls below the safety level. Reorders from the preferred supplier, and escalates to the buyer only when that supplier can't deliver in time.",
  },
];

/** The step-by-step tutorial linked from the tip at the bottom of the intro. */
export const TUTORIAL = {
  title: 'Building Your First Supply Chain Decision Intelligence Solution with InterSystems Supply Chain Orchestrator Using SCO Workbench',
  url: 'https://community.intersystems.com/post/building-your-first-supply-chain-decision-intelligence-solution-intersystems-supply-chain',
} as const;

/**
 * Stage 1's SQL source (design §9.10): reviewed fixture SQL for the template
 * tree and the test trees (the queries of §9.7 / §9.11), matched on the precise
 * question. Like the SCO AI Assistant, a fixture is written for the PREVIEW
 * record with literal values, so it goes through exactly the same validation,
 * parameterisation and equivalence check as assistant SQL. Anything without a
 * fixture is written by the user in the preview's SQL editor (manual SQL).
 *
 * Placeholders: {{record}} the preview record's uid, {{example}} the example row
 * of an ancestor's set, {{v1}}… the request values in order, {{m1}}… capture
 * groups of the fixture's first pattern.
 */
import {
  SqlGenerationError,
  type GeneratedSql,
  type GenerationKind,
  type GenerationRequest,
  type SqlGenerator,
} from './generator-port.js';

export interface SqlFixture {
  id: string;
  kind: GenerationKind;
  bindingType: string;
  /** Every pattern must match the question; the first one's groups become {{m1}}…. */
  match: RegExp[];
  sql: string;
}

export const SQL_FIXTURES: readonly SqlFixture[] = [
  {
    id: 'E1-other-shipments-due-today',
    kind: 'rowSet',
    bindingType: 'SupplyShipment',
    match: [/\b(due|arriv\w*|coming)\b/i, /\btoday\b/i],
    sql: `SELECT s.uid, s.estimatedTimeOfArrival, s.supplierId, s.carrierId
FROM SC_Data.SupplyShipment s
WHERE CAST(s.estimatedTimeOfArrival AS DATE) = CAST(GETDATE() AS DATE)
  AND s.actualTimeOfArrival IS NULL
  AND s.uid <> '{{record}}'`,
  },
  {
    id: 'E2-supplier-late-this-month',
    kind: 'rowSet',
    bindingType: 'SupplyShipment',
    match: [/\blate\b|after their committed/i, /\bmonth\b/i],
    sql: `SELECT o.uid, o.committedTimeOfArrival, o.actualTimeOfArrival
FROM SC_Data.SupplyShipment o
JOIN SC_Data.SupplyShipment t ON t.supplierId = o.supplierId
WHERE t.uid = '{{record}}'
  AND o.actualTimeOfArrival > o.committedTimeOfArrival
  AND YEAR(o.actualTimeOfArrival) = YEAR(GETDATE())
  AND MONTH(o.actualTimeOfArrival) = MONTH(GETDATE())`,
  },
  {
    id: 'E3-stock-at-destination',
    kind: 'rowSet',
    bindingType: 'SupplyShipment',
    match: [/inventory|stock/i, /destination|warehouse/i],
    sql: `SELECT i.uid, i.productId, i.quantity
FROM SC_Data.ProductInventory i
JOIN SC_Data.SupplyShipment s ON s.destinationLocationId = i.siteLocationId
WHERE s.uid = '{{record}}'
  AND i.productId IN (SELECT l.productId FROM SC_Data.SupplyShipmentLine l
                      WHERE l.supplyShipmentId = '{{record}}')`,
  },
  {
    id: 'E10b-same-supplier-due-within-days',
    kind: 'rowSet',
    bindingType: 'SupplyShipment',
    match: [/within the next|within \S+ days|due within/i, /supplier/i],
    sql: `SELECT o.uid, o.estimatedTimeOfArrival
FROM SC_Data.SupplyShipment o
JOIN SC_Data.SupplyShipment t ON t.supplierId = o.supplierId
WHERE t.uid = '{{record}}' AND o.uid <> '{{record}}'
  AND o.actualTimeOfArrival IS NULL
  AND o.estimatedTimeOfArrival BETWEEN GETDATE() AND DATEADD('dd', {{v1}}, GETDATE())`,
  },
  {
    id: 'E4-more-than-n-days-early',
    kind: 'scalar',
    bindingType: 'SupplyShipment',
    match: [/more than (\d+) days? (?:early|before)/i],
    sql: `SELECT CASE WHEN DATEDIFF('dd', estimatedTimeOfArrival, committedTimeOfArrival) > {{m1}} THEN 1 ELSE 0 END AS answer
FROM SC_Data.SupplyShipment WHERE uid = '{{record}}'`,
  },
  {
    id: 'E10a-days-early',
    kind: 'scalar',
    bindingType: 'SupplyShipment',
    match: [/number of days|how many days/i],
    sql: `SELECT DATEDIFF('dd', estimatedTimeOfArrival, committedTimeOfArrival) AS answer
FROM SC_Data.SupplyShipment WHERE uid = '{{record}}'`,
  },
  {
    id: 'E5-transport-mode',
    kind: 'scalar',
    bindingType: 'SupplyShipment',
    match: [/transportMode|transport mode|travels/i],
    sql: `SELECT CASE UPPER(transportMode)
         WHEN 'AIR' THEN 'Air' WHEN 'SEA' THEN 'Ocean'
         WHEN 'TRUCK' THEN 'Road' WHEN 'RAIL' THEN 'Road' END AS answer
FROM SC_Data.SupplyShipment WHERE uid = '{{record}}'`,
  },
  {
    id: 'E7-carrier-preferred',
    kind: 'scalar',
    bindingType: 'SupplyShipment',
    match: [/preferred/i, /carrier/i],
    sql: `SELECT CASE WHEN c.type = 'Contract' THEN 1 ELSE 0 END AS answer
FROM SC_Data.SupplyShipment s
JOIN SC_Data.Carrier c ON c.uid = s.carrierId
WHERE s.uid = '{{v1}}'`,
  },
  {
    id: 'E11-shipping-cost-over',
    kind: 'scalar',
    bindingType: 'SupplyShipment',
    match: [/shipping ?cost\b.*?\b(?:over|more than|greater than|above)\s+\$?([\d,]+)/i],
    sql: `SELECT CASE WHEN shippingCost > {{m1}} THEN 1 ELSE 0 END AS answer
FROM SC_Data.SupplyShipment WHERE uid = '{{record}}'`,
  },
  {
    id: 'E8-same-supplier',
    kind: 'perRecord',
    bindingType: 'SupplyShipment',
    match: [/same supplier/i],
    sql: `SELECT CASE WHEN o.supplierId = t.supplierId THEN 1 ELSE 0 END AS answer
FROM SC_Data.SupplyShipment o, SC_Data.SupplyShipment t
WHERE o.uid = '{{example}}' AND t.uid = '{{record}}'`,
  },
  {
    id: 'E9-same-destination',
    kind: 'perRecord',
    bindingType: 'SupplyShipment',
    match: [/same (?:destination|warehouse)/i],
    sql: `SELECT CASE WHEN o.destinationLocationId = t.destinationLocationId THEN 1 ELSE 0 END AS answer
FROM SC_Data.SupplyShipment o, SC_Data.SupplyShipment t
WHERE o.uid = '{{example}}' AND t.uid = '{{record}}'`,
  },
];

function escapeLiteral(v: string): string {
  return v.replace(/'/g, "''");
}

/** Fill a fixture's placeholders from a request. */
export function fillFixture(f: SqlFixture, req: GenerationRequest): string {
  const m = f.match[0]!.exec(req.question);
  return f.sql.replace(/\{\{(record|example|v\d+|m\d+)\}\}/g, (_, key: string) => {
    if (key === 'record') return escapeLiteral(req.recordUid);
    if (key === 'example') {
      if (!req.exampleUid) throw new SqlGenerationError('This condition needs an example record of the earlier set.', 'no-example');
      return escapeLiteral(req.exampleUid);
    }
    const n = Number(key.slice(1));
    const raw = key.startsWith('v') ? req.values[n - 1]?.value : m?.[n];
    if (raw === undefined) throw new SqlGenerationError(`The question does not provide ${key}.`, 'no-fixture');
    return escapeLiteral(raw.replace(/,/g, ''));
  });
}

export function findFixture(req: GenerationRequest): SqlFixture | undefined {
  return SQL_FIXTURES.find((f) => f.kind === req.kind && f.bindingType === req.bindingType && f.match.every((re) => re.test(req.question)));
}

export class MockSqlGenerator implements SqlGenerator {
  readonly kind = 'mock' as const;

  async generate(req: GenerationRequest): Promise<GeneratedSql> {
    const f = findFixture(req);
    if (!f) {
      throw new SqlGenerationError(
        'There is no reviewed SQL for this question in stage 1. Write the SQL yourself with "Edit SQL" (it is validated the same way), or switch the process to the SCO AI Assistant.',
        'no-fixture',
      );
    }
    return {
      sql: fillFixture(f, req),
      requestedAt: new Date().toISOString(),
      requestText: `fixture ${f.id}: ${req.question}`,
      by: 'mock',
    };
  }
}

import { describe, it, expect } from 'vitest';
import { NativeSqlRunner } from '../../src/process/sql/runner.js';
import type { NativeClient } from '../../src/iris/native-client.js';
import { normalizeSql, tokenize } from '../../src/process/sql/tokenizer.js';
import {
  analyzeStatement,
  checkAnswerQuery,
  checkRowSet,
  scalarInputsView,
  SqlCheckError,
  withAnswerAlias,
} from '../../src/process/sql/statement.js';
import { parameterize, type PreviewValue } from '../../src/process/sql/parameterize.js';
import { bindMarkers, checkMarkers, markersIn, parseMarker, renderFrozen } from '../../src/process/sql/markers.js';
import {
  composeAnswer,
  composeEvidence,
  correlate,
  deriveOutput,
  deriveSetAnswer,
  deriveSetEvidence,
  templateAnswer,
} from '../../src/process/sql/derive.js';

function reason(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof SqlCheckError) return err.reason;
    throw err;
  }
  return 'ok';
}

const UID: PreviewValue = { marker: 'impacted_uid', value: 'SS-1044', kind: 'string' };

const E1 = `SELECT s.uid, s.estimatedTimeOfArrival, s.supplierId, s.carrierId
FROM SC_Data.SupplyShipment s
WHERE CAST(s.estimatedTimeOfArrival AS DATE) = CAST(GETDATE() AS DATE)
  AND s.actualTimeOfArrival IS NULL
  AND s.uid <> 'SS-1044'`;

describe('tokenizer', () => {
  it('keeps literals, quoted names and comments apart', () => {
    const kinds = tokenize(`SELECT 'it''s' AS "a b" -- DELETE\n/* DROP */ FROM x`).filter((t) => t.kind !== 'ws').map((t) => t.kind);
    expect(kinds).toEqual(['ident', 'string', 'ident', 'qident', 'comment', 'comment', 'ident', 'ident']);
  });

  it('rejects an unterminated string or comment', () => {
    expect(() => tokenize("SELECT 'oops")).toThrow(/never closed/);
    expect(() => tokenize('SELECT 1 /* oops')).toThrow(/never closed/);
  });

  it('normalizes to one line without comments', () => {
    expect(normalizeSql('SELECT  a\n -- note\n FROM   SC_Data.T')).toBe('SELECT a FROM SC_Data.T');
  });
});

describe('analyzeStatement — read-only and allowed schemas (§9.4 step 1)', () => {
  it.each([
    ['UPDATE SC_Data.Supplier SET name = 1', 'not-select'],
    ['DELETE FROM SC_Data.Supplier', 'not-select'],
    ['INSERT INTO SC_Data.Supplier (uid) SELECT uid FROM SC_Data.Supplier', 'not-select'],
    ['SELECT uid INTO :x FROM SC_Data.Supplier', 'not-read-only'],
    ['SELECT 1; DELETE FROM SC_Data.Supplier', 'multiple-statements'],
    ['SELECT 1 FROM %SYS.Users', 'schema-not-allowed'],
    ['SELECT 1 FROM Ens.MessageHeader', 'schema-not-allowed'],
    ['SELECT 1 FROM SC_Core_AI_Vector.NER', 'schema-not-allowed'],
    ['SELECT SC_Data.SomeProc(1) AS answer', 'procedure-call'],
    ['SELECT 1 FROM Supplier', 'unqualified-table'],
    ['SELECT wbr.uid FROM SC_Data.Supplier wbr', 'reserved-alias'],
    ['SELECT uid FROM SC_Data.Supplier WHERE uid = ?', 'positional-param'],
    ['', 'empty'],
    ['SELECT uid FROM SC_Data.Supplier s JOIN Ens.Config x ON 1=1', 'schema-not-allowed'],
    ['SELECT (SELECT 1 FROM %Dictionary.CompiledClass) AS a FROM SC_Data.Supplier', 'schema-not-allowed'],
    // review: unbalanced brackets could hide a second clause from the scan
    ['SELECT uid FROM SC_Data.Supplier WHERE (1 = 1', 'unbalanced'],
    ['SELECT uid FROM SC_Data.Supplier WHERE 1 = 1)', 'unbalanced'],
    ["SELECT {fn CONCAT(uid, 'x') AS answer FROM SC_Data.Supplier", 'unbalanced'],
    ['SELECT uid FROM SC_Data.Supplier) UNION (SELECT 1', 'unbalanced'],
    // review: IRIS accepts parenthesized table references, which the table scan cannot see into
    ['SELECT 1 FROM (Ens.MessageHeader)', 'parenthesized-table'],
    ['SELECT 1 FROM SC_Data.Supplier s JOIN (Ens.Config c) ON 1 = 1', 'parenthesized-table'],
    ['SELECT 1 FROM (SC_Data.Supplier s JOIN Ens.Config c ON 1 = 1)', 'parenthesized-table'],
    // review: a CTE name means the CTE only after its own definition
    ['WITH Supplier AS (SELECT uid FROM Supplier) SELECT uid FROM Supplier', 'unqualified-table'],
    ['WITH a AS (SELECT uid FROM b), b AS (SELECT uid FROM SC_Data.Supplier) SELECT uid FROM a', 'unqualified-table'],
    ['WITH RECURSIVE r AS (SELECT uid FROM SC_Data.Supplier) SELECT uid FROM r', 'recursive-cte'],
    // review: unqualified calls resolve to stored functions in the default schema
    ['SELECT DeleteEverything(1) AS answer', 'procedure-call'],
    ['SELECT uid FROM SC_Data.Supplier WHERE MyProc(uid) = 1', 'procedure-call'],
    ['SELECT $$Kill^Util() AS answer', 'procedure-call'],
  ])('rejects %j', (sql, why) => expect(reason(() => analyzeStatement(sql))).toBe(why));

  it.each([
    'WITH late AS (SELECT uid FROM SC_Data.SupplyShipment) SELECT uid FROM late',
    'SELECT TOP 5 uid FROM SC_Data.Supplier',
    "SELECT CASE WHEN x = 1 THEN 'a' ELSE 'b' END AS answer FROM SC_Data.Supplier",
    'SELECT uid FROM SC_Data.Supplier WHERE uid IN (SELECT supplierId FROM SC_Data.SupplyShipment)',
    'SELECT uid -- DELETE everything\nFROM SC_Data.Supplier',
    "SELECT uid FROM SC_Data.Supplier WHERE name = 'DROP TABLE'",
    "SELECT TRIM(LEADING '0' FROM s.uid) AS answer FROM SC_Data.Supplier s",
    'SELECT CASE WHEN EXISTS (SELECT 1 FROM SC_Data.Supplier) THEN 1 ELSE 0 END AS answer',
    'SELECT i.uid FROM SC_Core_Data_Internal.IssueAnalysis i',
    'SELECT s.uid FROM SC_Data.SupplyShipment AS s LEFT OUTER JOIN SC_Data.Carrier c ON c.uid = s.carrierId',
    'SELECT uid FROM (SELECT uid FROM SC_Data.Supplier) x',
    'WITH a AS (SELECT uid FROM SC_Data.Supplier), b AS (SELECT uid FROM a) SELECT uid FROM b',
    "SELECT {fn CONCAT(uid, 'x')} AS answer FROM SC_Data.Supplier",
    'SELECT COALESCE(SUM(s.cost), 0) AS answer FROM SC_Data.SupplyShipment s WHERE DATEDIFF(day, s.eta, GETDATE()) > 2',
    'SELECT CAST(COUNT(*) AS INTEGER) AS answer FROM SC_Data.Supplier WHERE UPPER(name) LIKE \'A%\'',
  ])('accepts %j', (sql) => expect(reason(() => analyzeStatement(sql))).toBe('ok'));

  it('finds tables with their aliases', () => {
    const shape = analyzeStatement(
      'SELECT 1 FROM SC_Data.SupplyShipment o JOIN SC_Data.SupplyShipment AS t ON t.supplierId = o.supplierId, SC_Data.Carrier',
    );
    expect(shape.tables).toEqual([
      { schema: 'SC_Data', table: 'SupplyShipment', alias: 'o' },
      { schema: 'SC_Data', table: 'SupplyShipment', alias: 't' },
      { schema: 'SC_Data', table: 'Carrier', alias: null },
    ]);
  });
});

describe('row-set rules (§9.4 step 2)', () => {
  it('accepts E1 and requires the needed columns', () => {
    expect(reason(() => checkRowSet(E1, ['estimatedTimeOfArrival']))).toBe('ok');
    expect(reason(() => checkRowSet(E1, ['shippingCost']))).toBe('row-set-missing-column');
  });

  it.each([
    ['SELECT s.supplierId FROM SC_Data.SupplyShipment s', 'row-set-no-key'],
    ['SELECT s.uid FROM SC_Data.SupplyShipment s ORDER BY s.uid', 'row-set-order-by'],
    ['SELECT TOP 3 s.uid FROM SC_Data.SupplyShipment s', 'row-set-top'],
    ['SELECT o.uid, t.uid FROM SC_Data.SupplyShipment o, SC_Data.SupplyShipment t', 'row-set-duplicate-column'],
    ['SELECT s.uid, s.a + 1 FROM SC_Data.SupplyShipment s', 'row-set-unnamed-column'],
  ])('rejects %j', (sql, why) => expect(reason(() => checkRowSet(sql, []))).toBe(why));

  it('an ORDER BY inside a subquery is not the row set’s own', () => {
    expect(reason(() => checkRowSet('SELECT s.uid FROM SC_Data.SupplyShipment s WHERE s.uid IN (SELECT TOP 1 uid FROM SC_Data.SupplyShipment ORDER BY uid)', []))).toBe('ok');
  });

  it('answer queries return exactly one column, whatever it is called', () => {
    expect(reason(() => checkAnswerQuery('SELECT shippingCost AS answer FROM SC_Data.SupplyShipment'))).toBe('ok');
    expect(reason(() => checkAnswerQuery('SELECT shippingCost FROM SC_Data.SupplyShipment'))).toBe('ok');
    expect(reason(() => checkAnswerQuery('SELECT SUM(q) AS TOTALQUANTITYSHIPPED FROM SC_Data.SupplyShipmentLine'))).toBe('ok');
    expect(reason(() => checkAnswerQuery('SELECT 1 AS answer, 2 AS b'))).toBe('answer-shape');
    expect(reason(() => checkAnswerQuery('SELECT * FROM SC_Data.SupplyShipment'))).toBe('answer-shape');
    expect(reason(() => checkAnswerQuery('SELECT s.* FROM SC_Data.SupplyShipment s'))).toBe('answer-shape');
  });
});

describe('withAnswerAlias: the one column is stored as answer', () => {
  it.each([
    ['an explicit alias', 'SELECT SUM(QUANTITYSHIPPED) AS TOTALQUANTITYSHIPPED FROM SC_DATA.SUPPLYSHIPMENTLINE', 'SELECT SUM(QUANTITYSHIPPED) AS answer FROM SC_DATA.SUPPLYSHIPMENTLINE'],
    ['an implicit alias', 'SELECT SUM(q) total FROM SC_Data.L', 'SELECT SUM(q) AS answer FROM SC_Data.L'],
    ['a quoted alias', 'SELECT SUM(q) AS "Total qty" FROM SC_Data.L', 'SELECT SUM(q) AS answer FROM SC_Data.L'],
    ['no alias on an expression', 'SELECT SUM(q) FROM SC_Data.L', 'SELECT SUM(q) AS answer FROM SC_Data.L'],
    ['a bare column', 'SELECT s.shippingCost FROM SC_Data.SupplyShipment s', 'SELECT s.shippingCost AS answer FROM SC_Data.SupplyShipment s'],
    ['DISTINCT and TOP', 'SELECT DISTINCT TOP 1 s.status st FROM SC_Data.SupplyShipment s', 'SELECT DISTINCT TOP 1 s.status AS answer FROM SC_Data.SupplyShipment s'],
    ['a CASE with no FROM', "SELECT CASE WHEN 1 = 1 THEN 'a' ELSE 'b' END", "SELECT CASE WHEN 1 = 1 THEN 'a' ELSE 'b' END AS answer"],
    ['a subquery in the select list', 'SELECT (SELECT COUNT(*) FROM SC_Data.L l WHERE l.x = 1) AS n', 'SELECT (SELECT COUNT(*) FROM SC_Data.L l WHERE l.x = 1) AS answer'],
  ])('%s', (_what, sql, expected) => expect(withAnswerAlias(sql)).toBe(expected));

  it('keeps the layout, comments and literals; only the alias changes', () => {
    const sql = "SELECT SUM(l.quantityShipped)   AS   Total -- shipped\nFROM SC_Data.SupplyShipmentLine l\nWHERE l.note = 'AS Total'";
    expect(withAnswerAlias(sql)).toBe("SELECT SUM(l.quantityShipped) AS answer -- shipped\nFROM SC_Data.SupplyShipmentLine l\nWHERE l.note = 'AS Total'");
  });

  it('a query already returning answer (any case) is left exactly as written', () => {
    for (const sql of ['SELECT 1 AS answer', 'SELECT 1 AS ANSWER', 'SELECT t.answer FROM SC_Data.T t', 'SELECT 1   AS answer  -- x']) {
      expect(withAnswerAlias(sql)).toBe(sql);
    }
  });

  it('works on marked SQL, and still refuses two columns or "*"', () => {
    expect(withAnswerAlias('SELECT COUNT(*) n FROM SC_Data.L WHERE id = :impacted_uid', { derived: true })).toBe('SELECT COUNT(*) AS answer FROM SC_Data.L WHERE id = :impacted_uid');
    expect(reason(() => withAnswerAlias('SELECT a, b FROM SC_Data.L'))).toBe('answer-shape');
    expect(reason(() => withAnswerAlias('SELECT * FROM SC_Data.L'))).toBe('answer-shape');
  });
});

describe('parameterize (§9.4 steps 3–4)', () => {
  it('E1: the uid becomes :impacted_uid and GETDATE() becomes :run_now', () => {
    const r = parameterize(E1, [UID]);
    expect(r.sql).toBe(
      'SELECT s.uid, s.estimatedTimeOfArrival, s.supplierId, s.carrierId FROM SC_Data.SupplyShipment s WHERE CAST(s.estimatedTimeOfArrival AS DATE) = CAST(:run_now AS DATE) AND s.actualTimeOfArrival IS NULL AND s.uid <> :impacted_uid',
    );
    expect(r.replaced).toEqual({ impacted_uid: 1 });
    expect(r.flags).toEqual([]);
  });

  it('E3: a uid in two places becomes the marker twice', () => {
    const sql = `SELECT i.uid, i.productId, i.quantity FROM SC_Data.ProductInventory i JOIN SC_Data.SupplyShipment s ON s.destinationLocationId = i.siteLocationId WHERE s.uid = 'SS-1044' AND i.productId IN (SELECT l.productId FROM SC_Data.SupplyShipmentLine l WHERE l.supplyShipmentId = 'SS-1044')`;
    const r = parameterize(sql, [UID]);
    expect(r.replaced.impacted_uid).toBe(2);
    expect(markersIn(r.sql)).toEqual(['impacted_uid']);
    expect(renderFrozen(r.sql).params).toEqual([
      { from: 'impacted', field: 'uid' },
      { from: 'impacted', field: 'uid' },
    ]);
  });

  it('E10: a number that appears once becomes the node marker', () => {
    const sql = `SELECT o.uid, o.estimatedTimeOfArrival FROM SC_Data.SupplyShipment o JOIN SC_Data.SupplyShipment t ON t.supplierId = o.supplierId WHERE t.uid = 'SS-1044' AND o.uid <> 'SS-1044' AND o.actualTimeOfArrival IS NULL AND o.estimatedTimeOfArrival BETWEEN GETDATE() AND DATEADD('dd', 3, GETDATE())`;
    const r = parameterize(sql, [UID, { marker: 'node_n15', value: '3', kind: 'number' }]);
    expect(r.sql).toContain("DATEADD('dd', :node_n15, :run_now)");
    expect(renderFrozen(r.sql).params.map((p) => p.from)).toEqual(['impacted', 'impacted', 'run', 'node', 'run']);
  });

  it('a number that appears twice is ambiguous', () => {
    const sql = "SELECT TOP 3 o.uid FROM SC_Data.SupplyShipment o WHERE DATEADD('dd', 3, o.estimatedTimeOfArrival) > GETDATE()";
    expect(reason(() => parameterize(sql, [{ marker: 'node_n15', value: '3', kind: 'number' }]))).toBe('ambiguous-number');
  });

  it('a negative value matches only a negated number', () => {
    const r = parameterize('SELECT CASE WHEN x > -3 AND y > 3 THEN 1 ELSE 0 END AS answer', [{ marker: 'node_n2', value: '-3', kind: 'number' }]);
    expect(r.sql).toBe('SELECT CASE WHEN x > :node_n2 AND y > 3 THEN 1 ELSE 0 END AS answer');
  });

  it.each([
    ["SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE UPPER(uid) = UPPER('ss-1044')", 'leftover-value'],
    ["SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE uid = 'SS-' || '1044'", 'leftover-value'],
    ["SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE uid LIKE '%SS-1044%'", 'leftover-value'],
    // review: CONCAT folding and pieces of the value
    ["SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE uid = CONCAT('SS-', '1044')", 'leftover-value'],
    ["SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE uid = {fn CONCAT('SS-', '1044')}", 'leftover-value'],
    ["SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE uid LIKE 'SS-104%'", 'leftover-value'],
    ["SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE LEFT(uid, 6) = 'ss-104'", 'leftover-value'],
    ["SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE uid LIKE 'S_-1044'", 'leftover-value'],
  ])('rejects a leftover preview value: %j', (sql, why) => expect(reason(() => parameterize(sql, [UID]))).toBe(why));

  it.each([
    "SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE uid = 'SS-1044' AND uid LIKE 'SS-%'",
    "SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE uid = 'SS-1044' AND CONCAT(type, '-') = 'SS-'",
  ])('a short common prefix is not a piece of the value: %j', (sql) => expect(reason(() => parameterize(sql, [UID]))).toBe('ok'));

  it('a preview value inside a comment is ignored, not a leftover', () => {
    const r = parameterize("SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE uid = 'SS-1044' -- about SS-1044", [UID]);
    expect(r.sql).toBe('SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid');
  });

  it('constants that are not preview values stay', () => {
    const r = parameterize("SELECT CASE WHEN c.type = 'Contract' THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment s JOIN SC_Data.Carrier c ON c.uid = s.carrierId WHERE s.uid = 'SS-1045'", [
      { marker: 'out_n2_earliestOtherShipmentUid', value: 'SS-1045', kind: 'string' },
    ]);
    expect(r.sql).toContain("c.type = 'Contract'");
    expect(r.sql).toContain('s.uid = :out_n2_earliestOtherShipmentUid');
  });

  it.each([
    ['SELECT NOW() AS answer', 'SELECT :run_now AS answer'],
    ['SELECT CURRENT_TIMESTAMP AS answer', 'SELECT :run_now AS answer'],
    ['SELECT CURRENT_TIMESTAMP(3) AS answer', 'SELECT :run_now AS answer'],
    ['SELECT SYSDATE AS answer', 'SELECT :run_now AS answer'],
    ['SELECT CURRENT_DATE AS answer', 'SELECT CAST(:run_now AS DATE) AS answer'],
    ['SELECT CURDATE() AS answer', 'SELECT CAST(:run_now AS DATE) AS answer'],
    ['SELECT {fn NOW()} AS answer', 'SELECT :run_now AS answer'],
  ])('clock: %j', (sql, out) => expect(parameterize(sql, []).sql).toBe(out));

  it('GETUTCDATE() is refused (the run uses the local clock)', () => {
    expect(reason(() => parameterize('SELECT GETUTCDATE() AS answer', []))).toBe('clock-utc');
  });

  it('flags a fixed date literal', () => {
    const r = parameterize("SELECT 1 AS answer FROM SC_Data.SupplyShipment WHERE estimatedTimeOfArrival > '2026-10-14'", []);
    expect(r.flags.map((f) => f.code)).toEqual(['FIXED_DATE']);
    expect(r.flags[0]!.detail).toContain('2026-10-14');
  });
});

describe('markers (§9.4.1)', () => {
  it('parses every marker kind', () => {
    expect(parseMarker('impacted_uid')).toEqual({ from: 'impacted', field: 'uid' });
    expect(parseMarker('impacted_shippingCost')).toEqual({ from: 'impacted', field: 'shippingCost' });
    expect(parseMarker('issue_uid')).toEqual({ from: 'issue', field: 'uid' });
    expect(parseMarker('run_now')).toEqual({ from: 'run', field: 'now' });
    expect(parseMarker('node_n15')).toEqual({ from: 'node', nodeId: 'n15' });
    expect(parseMarker('out_n2_earliestOtherShipmentUid')).toEqual({ from: 'output', nodeId: 'n2', name: 'earliestOtherShipmentUid' });
    expect(parseMarker('record_uid')).toBe('record');
    expect(parseMarker('nope')).toBeNull();
    expect(parseMarker('node_x')).toBeNull();
  });

  it('a marker used twice renders as two ?s, and a ? inside a literal is not a parameter', () => {
    const r = renderFrozen("SELECT CASE WHEN :run_now > :run_now THEN '?' END AS answer");
    expect(r.sql).toBe("SELECT CASE WHEN ? > ? THEN '?' END AS answer");
    expect(r.params).toHaveLength(2);
  });

  it('rejects :record_uid and unknown markers when rendering', () => {
    expect(reason(() => renderFrozen('SELECT :record_uid AS answer'))).toBe('record-marker');
    expect(reason(() => renderFrozen('SELECT :bogus AS answer'))).toBe('unknown-marker');
    expect(reason(() => checkMarkers('SELECT :record_uid AS answer'))).toBe('record-marker');
    expect(reason(() => checkMarkers('SELECT :record_uid AS answer', true))).toBe('ok');
  });

  it('binds values in ? order and refuses a missing one', () => {
    expect(bindMarkers('SELECT 1 WHERE a = :impacted_uid AND b < :run_now AND c = :impacted_uid', { impacted_uid: 'X', run_now: 'T' })).toEqual({
      sql: 'SELECT 1 WHERE a = ? AND b < ? AND c = ?',
      args: ['X', 'T', 'X'],
      names: ['impacted_uid', 'run_now', 'impacted_uid'],
    });
    expect(reason(() => bindMarkers('SELECT :run_now', {}))).toBe('unbound-marker');
  });
});

describe('derivation and composition (§9.2, §9.5)', () => {
  const R1 = parameterize(E1, [UID]).sql;

  it('EXISTS, COUNT > n and SUM answers embed the row set verbatim', () => {
    expect(deriveSetAnswer(R1, { fn: 'exists' })).toBe(`SELECT CASE WHEN EXISTS (${R1}) THEN 1 ELSE 0 END AS answer`);
    expect(deriveSetAnswer(R1, { fn: 'count', op: '>', value: 2 })).toBe(
      `SELECT CASE WHEN (SELECT COUNT(*) FROM (${R1}) wbr) > 2 THEN 1 ELSE 0 END AS answer`,
    );
    expect(deriveSetAnswer(R1, { fn: 'sum', column: 'quantity', emptyAs: 0 })).toBe(
      `SELECT COALESCE(SUM(wbr.quantity), 0) AS answer FROM (${R1}) wbr`,
    );
    expect(deriveSetAnswer(R1, { fn: 'max', column: 'quantity' })).toBe(`SELECT MAX(wbr.quantity) AS answer FROM (${R1}) wbr`);
    expect(deriveSetAnswer(R1, { fn: 'count' })).toBe(`SELECT COUNT(*) AS answer FROM (${R1}) wbr`);
  });

  it('refuses a bad aggregate', () => {
    expect(reason(() => deriveSetAnswer(R1, { fn: 'sum' }))).toBe('aggregate-column');
    expect(reason(() => deriveSetAnswer(R1, { fn: 'sum', column: 'a; DROP' }))).toBe('bad-column');
    expect(reason(() => deriveSetAnswer(R1, { fn: 'count', op: '>', value: 1.5 }))).toBe('bad-count');
  });

  it('evidence and outputs order by the given columns then the key', () => {
    expect(deriveSetEvidence(R1, [{ column: 'estimatedTimeOfArrival', dir: 'asc' }])).toBe(
      `SELECT TOP 10 wbr.* FROM (${R1}) wbr ORDER BY wbr.estimatedTimeOfArrival, wbr.uid`,
    );
    expect(deriveSetEvidence(R1)).toBe(`SELECT TOP 10 wbr.* FROM (${R1}) wbr ORDER BY wbr.uid`);
    expect(deriveOutput(R1, [{ column: 'estimatedTimeOfArrival', dir: 'desc' }])).toBe(
      `SELECT TOP 1 wbr.uid AS "value" FROM (${R1}) wbr ORDER BY wbr.estimatedTimeOfArrival DESC, wbr.uid`,
    );
  });

  const PER = parameterize(
    "SELECT CASE WHEN o.supplierId = t.supplierId THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment o, SC_Data.SupplyShipment t WHERE o.uid = 'SS-1045' AND t.uid = 'SS-1044'",
    [UID, { marker: 'record_uid', value: 'SS-1045', kind: 'string' }],
  ).sql;

  it('correlates a per-record condition: no alias, :record_uid → wbr.uid', () => {
    expect(correlate(PER)).toBe(
      'SELECT CASE WHEN o.supplierId = t.supplierId THEN 1 ELSE 0 END FROM SC_Data.SupplyShipment o, SC_Data.SupplyShipment t WHERE o.uid = wbr.uid AND t.uid = :impacted_uid',
    );
  });

  it('composes ANY, ALL, NONE and COUNT', () => {
    const p = `(${correlate(PER)})`;
    expect(composeAnswer(R1, PER, 'any')).toBe(`SELECT CASE WHEN EXISTS (SELECT 1 FROM (${R1}) wbr WHERE ${p} = 1) THEN 1 ELSE 0 END AS answer`);
    expect(composeAnswer(R1, PER, 'all')).toContain(`WHEN NOT EXISTS (${R1}) THEN NULL`);
    expect(composeAnswer(R1, PER, 'none')).toContain('THEN 0 ELSE 1 END AS answer');
    expect(composeAnswer(R1, PER, { count: { op: '>=', value: 2 } })).toBe(
      `SELECT CASE WHEN (SELECT COUNT(*) FROM (${R1}) wbr WHERE ${p} = 1) >= 2 THEN 1 ELSE 0 END AS answer`,
    );
    expect(composeEvidence(R1, PER, [], 'sameSupplier')).toBe(`SELECT TOP 10 wbr.*, ${p} AS sameSupplier FROM (${R1}) wbr ORDER BY wbr.uid`);
    expect(markersIn(composeAnswer(R1, PER, 'any'))).not.toContain('record_uid');
  });

  it('templates read one field of the impacted record', () => {
    expect(templateAnswer('SC_Data.SupplyShipment', 'shippingCost')).toBe('SELECT shippingCost AS answer FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid');
    expect(reason(() => templateAnswer('SC_Data.SupplyShipment', 'x; DROP'))).toBe('bad-column');
  });
});

describe('scalar inputs view (§9.2 evidence)', () => {
  it('E4: one table, unqualified columns', () => {
    expect(
      scalarInputsView(
        "SELECT CASE WHEN DATEDIFF('dd', estimatedTimeOfArrival, committedTimeOfArrival) > 2 THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid",
      ),
    ).toBe('SELECT TOP 10 uid, estimatedTimeOfArrival, committedTimeOfArrival FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid');
  });

  it('E7: a join keys every table and qualifies the columns', () => {
    expect(
      scalarInputsView(
        "SELECT CASE WHEN c.type = 'Contract' THEN 1 ELSE 0 END AS answer FROM SC_Data.SupplyShipment s JOIN SC_Data.Carrier c ON c.uid = s.carrierId WHERE s.uid = :out_n2_x",
      ),
    ).toBe('SELECT TOP 10 s.uid AS s_uid, c.uid AS c_uid, c.type AS c_type FROM SC_Data.SupplyShipment s JOIN SC_Data.Carrier c ON c.uid = s.carrierId WHERE s.uid = :out_n2_x');
  });

  it('an aggregate over the whole result lists the records it went over, with the columns it compared', () => {
    expect(scalarInputsView('SELECT COUNT(*) AS answer FROM SC_Data.SupplyShipment')).toBe('SELECT TOP 10 uid FROM SC_Data.SupplyShipment');
    expect(scalarInputsView('SELECT MAX(shippingCost) AS answer FROM SC_Data.SupplyShipment')).toBe('SELECT TOP 10 uid, shippingCost FROM SC_Data.SupplyShipment');
    // The LowInventory n3 kind: an on-time rate over a join.
    expect(
      scalarInputsView(
        'SELECT CASE WHEN COUNT(*) = 0 THEN 0 WHEN 1.0 * SUM(CASE WHEN ss.actualShipDate <= ss.committedTimeOfArrival THEN 1 ELSE 0 END) / COUNT(*) >= 0.7 THEN 1 ELSE 0 END AS answer ' +
          "FROM SC_Data.SupplyShipment ss INNER JOIN SC_Data.Supplier s ON ss.supplierId = s.uid WHERE ss.deliveredDateTime IS NOT NULL AND s.name = 'Fujikura Limited'",
      ),
    ).toBe(
      'SELECT TOP 10 ss.uid AS ss_uid, s.uid AS s_uid, ss.actualShipDate AS ss_actualShipDate, ss.committedTimeOfArrival AS ss_committedTimeOfArrival ' +
        "FROM SC_Data.SupplyShipment ss INNER JOIN SC_Data.Supplier s ON ss.supplierId = s.uid WHERE ss.deliveredDateTime IS NOT NULL AND s.name = 'Fujikura Limited'",
    );
  });

  it.each([
    'SELECT (SELECT 1 FROM SC_Data.Carrier) AS answer FROM SC_Data.SupplyShipment',
    'SELECT shippingCost AS answer FROM SC_Data.SupplyShipment GROUP BY shippingCost',
    'SELECT COUNT(*) AS answer FROM SC_Data.SupplyShipment HAVING COUNT(*) > 2',
    'SELECT CASE WHEN :node_n3 > 1 THEN 1 ELSE 0 END AS answer',
  ])('refuses %j', (sql) => expect(scalarInputsView(sql)).toBeNull());
});

describe('NativeSqlRunner install rules (review)', () => {
  const ok = JSON.stringify({ ok: 1, columns: ['answer'], rows: [{ answer: 1 }], ms: 1 });
  function native(errors: string[]) {
    const calls: string[] = [];
    return {
      calls,
      client: {
        callValue: (_cls: string, method: string) => {
          calls.push(method);
          const e = errors.shift();
          if (e) throw new Error(e);
          return ok;
        },
      } as unknown as NativeClient,
    };
  }

  it('a missing class is installed once, then the call is retried', async () => {
    const n = native(['<CLASS DOES NOT EXIST> *SC.Workbench.BP.IssueContext']);
    let installs = 0;
    const r = new NativeSqlRunner(n.client, async () => void installs++);
    expect((await r.run('SELECT 1 AS answer', [], 1)).ok).toBe(true);
    expect(installs).toBe(1);
    expect(n.calls).toEqual(['PreviewJson', 'PreviewJson']);
  });

  it('a missing METHOD means an older version: never installed over, a readable error instead', async () => {
    const n = native(['<METHOD DOES NOT EXIST> *PreviewJson,SC.Workbench.BP.IssueContext']);
    let installs = 0;
    const r = new NativeSqlRunner(n.client, async () => void installs++, () => new Error('upgrade them first'));
    await expect(r.run('SELECT 1 AS answer', [], 1)).rejects.toThrow(/upgrade them first/);
    expect(installs).toBe(0);
  });

  it('installs at most once, and other errors pass through', async () => {
    const n = native(['<CLASS DOES NOT EXIST> x', '<CLASS DOES NOT EXIST> x']);
    let installs = 0;
    const r = new NativeSqlRunner(n.client, async () => void installs++);
    await expect(r.run('SELECT 1 AS answer', [], 1)).rejects.toThrow(/CLASS DOES NOT EXIST/);
    expect(installs).toBe(1);
    const other = new NativeSqlRunner(native(['<PROTECT>']).client, async () => void installs++);
    await expect(other.prepareError('SELECT 1')).rejects.toThrow(/PROTECT/);
    expect(installs).toBe(1);
  });
});

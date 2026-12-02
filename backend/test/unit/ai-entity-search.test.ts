import { describe, it, expect } from 'vitest';
import {
  analyseTerm,
  columnValues,
  columnValuesSql,
  parseNerMetadata,
  parseTableName,
  searchEntities,
  type EntityMatch,
} from '../../src/ai-assistant/entity-search.js';
import type { NativeClient } from '../../src/iris/native-client.js';
import type { SqlQuerier } from '../../src/iris/schema-ops.js';
import { ValidationError } from '../../src/iris/iris-error.js';

/** The SC_Data catalog and rows the fake SQL answers from (stored spellings, mixed case). */
const DATA: Record<string, Record<string, string[]>> = {
  Carrier: { name: ['UPS', 'FedEx', 'DHL'], status: ['Active'] },
  Supplier: { name: ['ACME Industrial Ltd', 'Acme Logistics', 'Bolt Co'] },
  Location: { name: ['Boston DC', 'Austin Plant'] },
  Customer: { name: ['Boston Retail'] },
  SupplyShipment: { status: ['Delayed', 'Delivered', 'Shipped'], transportMode: ['Air', 'Road', 'Sea'] },
};

/** NER rows as SCO's ReverseIndexTask writes them: values upper-cased by SELECT DISTINCT. */
const NER = [
  ['FEDEX', 'SC_Data.Carrier', 'name'],
  ['ACME INDUSTRIAL LTD', 'SC_Data.Supplier', 'name'],
  ['ACME LOGISTICS', 'SC_Data.Supplier', 'name'],
  ['BOSTON DC', 'SC_Data.Location', 'name'],
  ['BOSTON RETAIL', 'SC_Data.Customer', 'name'],
  ['DELAYED', 'SC_Data.SupplyShipment', 'status'],
  ['GONE CARRIER', 'SC_Data.Carrier', 'name'],
];

interface FakeSql extends SqlQuerier {
  statements: { sql: string; params: unknown[] }[];
}

function fakeSql(opts: { metadataAsObject?: boolean } = {}): FakeSql {
  const statements: { sql: string; params: unknown[] }[] = [];
  const query = async <Row>(sql: string, params: unknown[] = []): Promise<Row[]> => {
    statements.push({ sql, params });
    if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
      const [, t, c] = params as string[];
      const table = Object.keys(DATA).find((k) => k.toUpperCase() === t);
      const column = table ? Object.keys(DATA[table]!).find((k) => k.toUpperCase() === c) : undefined;
      return (table && column ? [{ TABLE_NAME: table, COLUMN_NAME: column, DATA_TYPE: 'VARCHAR' }] : []) as Row[];
    }
    if (sql.includes('FROM SC_Core_AI_Vector.NER')) {
      const prefix = String(params[0]).replace(/%$/, '').replace(/\\(.)/g, '$1').toUpperCase();
      const filters = (params.slice(1) as string[]).map((p) => p.replace(/^%|%$/g, '').replace(/\\(.)/g, '$1'));
      return NER.filter(([doc]) => doc!.startsWith(prefix))
        .map(([document, table, column]) => {
          const meta = `{"table": "${table}", "column": "${column}"}`;
          return { document, metadata: opts.metadataAsObject ? JSON.parse(meta) : meta, _meta: meta };
        })
        .filter((r) => filters.every((f) => r._meta.includes(f))) as Row[];
    }
    const live = /^SELECT DISTINCT %EXACT\((\w+)\) AS v FROM SC_Data\.(\w+) WHERE \1 IN \(/.exec(sql);
    if (live) {
      const stored = DATA[live[2]!]?.[live[1]!] ?? [];
      const wanted = (params as string[]).map((p) => p.toUpperCase());
      return stored.filter((v) => wanted.includes(v.toUpperCase())).map((v) => ({ v })) as Row[];
    }
    const values = /^SELECT DISTINCT TOP 50 %EXACT\((\w+)\) AS value FROM SC_Data\.(\w+) /.exec(sql);
    if (values) {
      const stored = DATA[values[2]!]?.[values[1]!] ?? [];
      const prefix = params[0] ? String(params[0]).toUpperCase() : '';
      return stored.filter((v) => v.toUpperCase().startsWith(prefix)).sort().map((value) => ({ value })) as Row[];
    }
    throw new Error(`unexpected SQL ${sql}`);
  };
  return { query, statements } as FakeSql;
}

interface SemanticHit {
  term: string;
  table: string;
  column: string;
  value: string;
  score: number;
}

function fakeNative(
  answer: { installed?: boolean; json?: unknown; throws?: Error } = {},
): NativeClient & { searches: unknown[][] } {
  const searches: unknown[][] = [];
  return {
    searches,
    callValue: (cls: string, method: string, ...args: unknown[]) => {
      if (cls === '%Dictionary.CompiledClass') return answer.installed === false ? 0n : 1n;
      if (cls === 'SC.Workbench.AI.EntitySearch' && method === 'Search') {
        searches.push(args);
        if (answer.throws) throw answer.throws;
        return typeof answer.json === 'string' ? answer.json : JSON.stringify(answer.json ?? { ok: true, results: [] });
      }
      throw new Error(`unexpected ${cls}.${method}`);
    },
  } as unknown as NativeClient & { searches: unknown[][] };
}

const semantic = (results: SemanticHit[]) => ({ ok: true, results });

describe('searchEntities — semantic', () => {
  it('calls EntitySearch with k = 15 and threshold 0.3, and returns results best first, spelled as stored', async () => {
    const native = fakeNative({
      json: semantic([
        { term: 'fedx', table: 'SC_Data.Carrier', column: 'name', value: 'FEDEX', score: 0.84 },
        { term: 'fedx', table: 'SC_Data.Supplier', column: 'name', value: 'BOLT CO', score: 0.41 },
      ]),
    });
    const r = await searchEntities({ native, sql: fakeSql() }, { terms: ['fedx'] });
    expect(native.searches[0]).toEqual([JSON.stringify(['fedx']), '', '', 15, 0.3, '']);
    expect(r.method).toBe('semantic');
    expect(r.results.map((m) => [m.value, m.indexedValue, m.score])).toEqual([
      ['FedEx', 'FEDEX', 0.84],
      ['Bolt Co', 'BOLT CO', 0.41],
    ]);
    expect(r.terms[0]).toMatchObject({ kind: 'clear', best: { value: 'FedEx', table: 'SC_Data.Carrier' } });
  });

  it('drops anything at or under the threshold, even if SCO sent it', async () => {
    const native = fakeNative({
      json: semantic([
        { term: 'fedx', table: 'SC_Data.Carrier', column: 'name', value: 'FEDEX', score: 0.3 },
        { term: 'fedx', table: 'SC_Data.Carrier', column: 'name', value: 'UPS', score: 0.12 },
      ]),
    });
    const r = await searchEntities({ native, sql: fakeSql() }, { terms: ['fedx'] });
    expect(r.results).toEqual([]);
    expect(r.terms[0]!.kind).toBe('none');
  });

  it('live check: a value no longer in its column is dropped and counted', async () => {
    const native = fakeNative({
      json: semantic([
        { term: 'gone', table: 'SC_Data.Carrier', column: 'name', value: 'GONE CARRIER', score: 0.9 },
        { term: 'gone', table: 'SC_Data.Carrier', column: 'name', value: 'DHL', score: 0.5 },
      ]),
    });
    const r = await searchEntities({ native, sql: fakeSql() }, { terms: ['gone'] });
    expect(r.dropped).toBe(1);
    expect(r.results.map((m) => m.value)).toEqual(['DHL']);
  });

  it('live check: a table or column that is not in the catalog is dropped, never put into SQL', async () => {
    const sql = fakeSql();
    const native = fakeNative({
      json: semantic([
        { term: 'x', table: 'SC_Data.Nope', column: 'name', value: 'X', score: 0.9 },
        { term: 'x', table: 'SC_Data.Carrier;DROP', column: 'name', value: 'X', score: 0.9 },
        { term: 'x', table: 'Ens_Config.Item', column: 'Name', value: 'X', score: 0.9 },
      ]),
    });
    const r = await searchEntities({ native, sql }, { terms: ['x'] });
    expect(r.results).toEqual([]);
    expect(r.dropped).toBe(3);
    expect(sql.statements.some((s) => /DROP|Ens_Config|Nope/.test(s.sql))).toBe(false);
  });

  it('same-column ambiguity → ask which value', async () => {
    const native = fakeNative({
      json: semantic([
        { term: 'acme', table: 'SC_Data.Supplier', column: 'name', value: 'ACME INDUSTRIAL LTD', score: 0.91 },
        { term: 'acme', table: 'SC_Data.Supplier', column: 'name', value: 'ACME LOGISTICS', score: 0.88 },
      ]),
    });
    const r = await searchEntities({ native, sql: fakeSql() }, { terms: ['acme'] });
    expect(r.terms[0]).toMatchObject({ kind: 'same-column' });
    expect(r.terms[0]!.options.map((o) => o.value)).toEqual(['ACME Industrial Ltd', 'Acme Logistics']);
    expect(r.terms[0]!.question).toBe(`Which SC_Data.Supplier.name do you mean by "acme"? 'ACME Industrial Ltd', 'Acme Logistics'`);
  });

  it('cross-column ambiguity → ask which kind of thing', async () => {
    const native = fakeNative({
      json: semantic([
        { term: 'boston', table: 'SC_Data.Location', column: 'name', value: 'BOSTON DC', score: 0.8 },
        { term: 'boston', table: 'SC_Data.Customer', column: 'name', value: 'BOSTON RETAIL', score: 0.78 },
      ]),
    });
    const r = await searchEntities({ native, sql: fakeSql() }, { terms: ['boston'] });
    expect(r.terms[0]!.kind).toBe('cross-column');
    expect(r.terms[0]!.question).toContain("SC_Data.Location.name = 'Boston DC'; SC_Data.Customer.name = 'Boston Retail'");
    expect(r.terms[0]!.question).toContain('Which kind of thing do you mean?');
  });

  it('a clear winner well ahead of the next is not an ambiguity', () => {
    const m = (value: string, score: number): EntityMatch => ({
      term: 't', table: 'SC_Data.Supplier', column: 'name', value, indexedValue: value.toUpperCase(), score, match: 'semantic',
    });
    expect(analyseTerm('t', [m('B', 0.6), m('A', 0.91)])).toMatchObject({ kind: 'clear', best: { value: 'A' } });
    expect(analyseTerm('t', [m('B', 0.85), m('A', 0.91)]).kind).toBe('same-column');
  });

  it('passes the table/column filter through, normalising a bare table name to SC_Data', async () => {
    const native = fakeNative({ json: semantic([]) });
    await searchEntities({ native, sql: fakeSql() }, { terms: ['x'], table: 'Supplier', column: 'name' });
    expect(native.searches[0]!.slice(1, 3)).toEqual(['SC_Data.Supplier', 'name']);
  });

  it('rejects bad input before calling SCO', async () => {
    const native = fakeNative();
    await expect(searchEntities({ native, sql: fakeSql() }, { terms: ['  '] })).rejects.toBeInstanceOf(ValidationError);
    await expect(searchEntities({ native, sql: fakeSql() }, { terms: Array.from({ length: 11 }, (_, i) => `t${i}`) })).rejects.toBeInstanceOf(ValidationError);
    await expect(searchEntities({ native, sql: fakeSql() }, { terms: ['x'], table: 'Ens_Config.Item' })).rejects.toThrow(/Only SC_Data/);
    await expect(searchEntities({ native, sql: fakeSql() }, { terms: ['x'], column: 'name; DROP' })).rejects.toBeInstanceOf(ValidationError);
    expect(native.searches).toEqual([]);
  });
});

describe('searchEntities — lexical fallback', () => {
  for (const [label, answer] of [
    ['credentials missing', { json: { ok: false, reason: 'not-configured', message: 'The SCO AI Assistant has no enabled credentials.' } }],
    ['the embedding provider is down', { json: { ok: false, reason: 'embedding-failed', message: 'Embedding the terms failed (APIConnectionError).' } }],
    ['the system class is missing', { installed: false }],
    ['the Native call throws', { throws: new Error('<CLASS DOES NOT EXIST>') }],
    ['SCO answers junk', { json: 'not json' }],
  ] as const) {
    it(`falls back to exact/prefix matching when ${label}`, async () => {
      const r = await searchEntities({ native: fakeNative(answer), sql: fakeSql() }, { terms: ['acme'] });
      expect(r.method).toBe('lexical');
      expect(r.fallbackReason).toBeTruthy();
      expect(r.results.map((m) => [m.value, m.match, m.score])).toEqual([
        ['Acme Logistics', 'prefix', null],
        ['ACME Industrial Ltd', 'prefix', null],
      ]);
      expect(r.terms[0]!.kind).toBe('same-column');
    });
  }

  it('an exact match ranks above prefixes and is "clear"', async () => {
    const r = await searchEntities({ native: fakeNative({ installed: false }), sql: fakeSql() }, { terms: ['delayed'] });
    expect(r.results[0]).toMatchObject({ value: 'Delayed', match: 'exact', table: 'SC_Data.SupplyShipment', column: 'status' });
    expect(r.terms[0]!.kind).toBe('clear');
  });

  it('handles metadata already parsed by Atelier, and LIKE wildcards in a term are literal', async () => {
    const sql = fakeSql({ metadataAsObject: true });
    const r = await searchEntities({ native: fakeNative({ installed: false }), sql }, { terms: ['fed', '100%_x'] });
    expect(r.results.map((m) => m.value)).toEqual(['FedEx']);
    const ner = sql.statements.filter((s) => s.sql.includes('NER'));
    expect(ner[1]!.params[0]).toBe('100\\%\\_x%');
    expect(ner[0]!.sql).toContain("ESCAPE '\\'");
  });

  it("the metadata filter mirrors SCO's json.dumps fragment (space after the colon), with its own ESCAPE", async () => {
    const sql = fakeSql();
    await searchEntities({ native: fakeNative({ installed: false }), sql }, { terms: ['acme'], table: 'SC_Data.Supplier', column: 'name' });
    const ner = sql.statements.find((s) => s.sql.includes('NER'))!;
    expect(ner.params.slice(1)).toEqual(['%"table": "SC\\_Data.Supplier"%', '%"column": "name"%']);
    expect(ner.sql.match(/ESCAPE/g)).toHaveLength(3);
  });

  it('an SCO that has never indexed (no NER table) finds nothing instead of failing; other SQL errors still throw', async () => {
    const failing = (message: string): SqlQuerier => {
      const base = fakeSql();
      return {
        query: async <Row>(sql: string, params?: unknown[]) => {
          if (sql.includes('SC_Core_AI_Vector.NER')) throw new Error(message);
          return base.query<Row>(sql, params);
        },
      } as SqlQuerier;
    };
    const missing = failing("SCO query failed: ERROR #5540: SQLCODE: -30 Message:  Table 'SC_CORE_AI_VECTOR.NER' not found");
    const r = await searchEntities({ native: fakeNative({ installed: false }), sql: missing }, { terms: ['acme'] });
    expect(r.method).toBe('lexical');
    expect(r.results).toEqual([]);
    expect(r.terms[0]!.kind).toBe('none');
    const broken = failing('SCO query failed: SQLCODE: -400 Message: Fatal error');
    await expect(searchEntities({ native: fakeNative({ installed: false }), sql: broken }, { terms: ['acme'] })).rejects.toThrow(/-400/);
  });

  it('bad-request from SCO is a validation error, not a silent fallback', async () => {
    const native = fakeNative({ json: { ok: false, reason: 'bad-request', message: 'terms must be a JSON array of strings.' } });
    await expect(searchEntities({ native, sql: fakeSql() }, { terms: ['x'] })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('columnValues (design §10.2.3)', () => {
  it('lists distinct values spelled as stored, from the catalog-validated column', async () => {
    const sql = fakeSql();
    const r = await columnValues(sql, { table: 'supplyshipment', column: 'TRANSPORTMODE' });
    expect(r).toEqual({ table: 'SC_Data.SupplyShipment', column: 'transportMode', values: ['Air', 'Road', 'Sea'], truncated: false });
    expect(sql.statements.at(-1)!.sql).toBe(
      'SELECT DISTINCT TOP 50 %EXACT(transportMode) AS value FROM SC_Data.SupplyShipment WHERE transportMode IS NOT NULL ORDER BY value',
    );
  });

  it('search is a bound %STARTSWITH parameter', async () => {
    const sql = fakeSql();
    const r = await columnValues(sql, { table: 'SC_Data.SupplyShipment', column: 'status', search: "De' OR 1=1" });
    expect(r.values).toEqual([]);
    const last = sql.statements.at(-1)!;
    expect(last.sql).toContain('AND status %STARTSWITH ?');
    expect(last.params).toEqual(["De' OR 1=1"]);
  });

  it('rejects a table or column that is not in the catalog, and anything outside SC_Data', async () => {
    const sql = fakeSql();
    await expect(columnValues(sql, { table: 'SC_Data.Carrier', column: 'nope' })).rejects.toThrow(/not a column of the SCO data model/);
    await expect(columnValues(sql, { table: 'SC_Data.Nope', column: 'name' })).rejects.toBeInstanceOf(ValidationError);
    await expect(columnValues(sql, { table: '%SYS.Task', column: 'Name' })).rejects.toBeInstanceOf(ValidationError);
    await expect(columnValues(sql, { table: 'SC_Core_AI_Data.Credentials', column: 'apiKey' })).rejects.toThrow(/Only SC_Data/);
    await expect(columnValues(sql, { table: 'SC_Data.Carrier', column: 'name) FROM x --' })).rejects.toBeInstanceOf(ValidationError);
    expect(sql.statements.every((s) => s.sql.includes('INFORMATION_SCHEMA'))).toBe(true);
  });

  it('truncated is set when the limit is reached', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ value: `v${i}` }));
    const sql: SqlQuerier = {
      query: async <Row>(s: string) =>
        (s.includes('INFORMATION_SCHEMA') ? [{ TABLE_NAME: 'Product', COLUMN_NAME: 'name' }] : rows) as Row[],
    };
    expect((await columnValues(sql, { table: 'Product', column: 'name' })).truncated).toBe(true);
  });

  it('columnValuesSql refuses a non-identifier even when handed one directly', () => {
    expect(() => columnValuesSql({ table: 'SC_Data.X', column: 'a b', dataType: '' }, false)).toThrow(ValidationError);
  });
});

describe('helpers', () => {
  it('parseTableName', () => {
    expect(parseTableName('Supplier')).toEqual({ schema: 'SC_Data', table: 'Supplier' });
    expect(parseTableName('sc_data.Supplier')).toEqual({ schema: 'SC_Data', table: 'Supplier' });
    expect(() => parseTableName('a.b.c')).toThrow(ValidationError);
    expect(() => parseTableName('')).toThrow(ValidationError);
  });

  it('parseNerMetadata: string, object, junk', () => {
    expect(parseNerMetadata('{"table": "SC_Data.Carrier", "column": "name"}')).toEqual({ table: 'SC_Data.Carrier', column: 'name' });
    expect(parseNerMetadata({ table: 'T', column: 'C' })).toEqual({ table: 'T', column: 'C' });
    expect(parseNerMetadata('{oops')).toEqual({ table: '', column: '' });
  });
});

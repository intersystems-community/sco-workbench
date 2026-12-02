/**
 * The exact columns written into a decision's SCO AI Assistant request
 * (schema-context.ts): the columns the Workbench AI mapped, checked against SCO,
 * and the foreign keys joining the tables involved — one short line, because the
 * assistant's planner rewrites the request and drops long context.
 */
import { describe, it, expect } from 'vitest';
import { buildSchemaContext, formatSchemaLine, qualifyField, qualifyTable, SCHEMA_MAX_CHARS, SCHEMA_MAX_TABLES, tablesNamedIn } from '../../src/process/sql/schema-context.js';
import type { SqlQuerier } from '../../src/iris/schema-ops.js';

const col = (table: string, name: string, type = 'varchar') => ({ TABLE_SCHEMA: 'SC_Data', TABLE_NAME: table, COLUMN_NAME: name, DATA_TYPE: type });
const fk = (table: string, column: string, ref: string) => ({
  TABLE_SCHEMA: 'SC_Data', TABLE_NAME: table, COLUMN_NAME: column, REFERENCED_TABLE_SCHEMA: 'SC_Data', REFERENCED_TABLE_NAME: ref, REFERENCED_COLUMN_NAME: 'uid',
});
const field = (given: string) => ({ given, ...(qualifyField(given) ?? { table: '', column: '' }) });

const LINE_COLUMNS = [col('SupplyShipment', 'uid'), col('SupplyShipment', 'supplierId'), col('SupplyShipmentLine', 'uid'), col('SupplyShipmentLine', 'supplyShipmentId'), col('SupplyShipmentLine', 'quantityShipped', 'numeric')];
const LINE_KEYS = [fk('SupplyShipmentLine', 'supplyShipmentId', 'SupplyShipment'), fk('SupplyShipment', 'supplierId', 'Supplier')];

describe('names', () => {
  it('tables and fields, with SC_Data as the default schema; anything else is not a name', () => {
    expect(qualifyTable('SupplyShipmentLine')).toBe('SC_Data.SupplyShipmentLine');
    expect(qualifyTable('SC_Data.Supplier')).toBe('SC_Data.Supplier');
    expect(qualifyTable('SC_Data.Supplier; DROP')).toBeNull();
    expect(qualifyField('SupplyShipmentLine.quantityShipped')).toEqual({ table: 'SC_Data.SupplyShipmentLine', column: 'quantityShipped' });
    expect(qualifyField('SC_Data.Supplier.name')).toEqual({ table: 'SC_Data.Supplier', column: 'name' });
    expect(qualifyField('quantity shipped')).toBeNull();
  });

  it('a table named in the question counts only as a whole word', () => {
    const known = ['SupplyShipment', 'SupplyShipmentLine', 'Supplier'];
    expect(tablesNamedIn('the quantityShipped of the SupplyShipmentLine records of this SupplyShipment', known)).toEqual(['SC_Data.SupplyShipment', 'SC_Data.SupplyShipmentLine']);
    expect(tablesNamedIn('SupplierX and SupplyShipments', known)).toEqual([]);
  });
});

describe('formatSchemaLine', () => {
  it('one line: the mapped columns, then the foreign keys joining the tables involved (not those to other tables)', () => {
    const s = formatSchemaLine(['SC_Data.SupplyShipment', 'SC_Data.SupplyShipmentLine'], [field('SupplyShipmentLine.quantityShipped')], LINE_COLUMNS, LINE_KEYS);
    expect(s.line).toBe(
      'Use these exact table and column names (the tables may have no data yet): ' +
        'SC_Data.SupplyShipmentLine.quantityShipped (numeric); ' +
        'SC_Data.SupplyShipmentLine.supplyShipmentId (varchar, references SC_Data.SupplyShipment.uid).',
    );
    expect(s.line).not.toContain('supplierId'); // Supplier is not involved
    expect(s.line).not.toContain('\n');
    expect(s.unknown).toEqual([]);
  });

  it('a mapped column SCO does not have comes back with the table’s real columns; a non-name with none', () => {
    const s = formatSchemaLine(['SC_Data.SupplyShipmentLine'], [field('SupplyShipmentLine.quantity'), field('quantity shipped')], LINE_COLUMNS, LINE_KEYS);
    expect(s.unknown).toEqual([
      { field: 'SupplyShipmentLine.quantity', table: 'SC_Data.SupplyShipmentLine', columns: ['uid', 'supplyShipmentId', 'quantityShipped'] },
      { field: 'quantity shipped', table: '', columns: [] },
    ]);
  });

  it('spelling follows SCO; nothing to name gives no line; the line stays short', () => {
    expect(formatSchemaLine(['SC_Data.SupplyShipmentLine'], [field('SupplyShipmentLine.QUANTITYSHIPPED')], LINE_COLUMNS, []).line).toContain('SC_Data.SupplyShipmentLine.quantityShipped (numeric)');
    expect(formatSchemaLine(['SC_Data.SupplyShipment'], [], LINE_COLUMNS, LINE_KEYS).line).toBe('');
    const many = Array.from({ length: 80 }, (_v, i) => col('T', `aRatherLongColumnName${i}`));
    const s = formatSchemaLine(['SC_Data.T'], many.map((c) => field(`T.${c.COLUMN_NAME}`)), many, []);
    expect(s.line.length).toBeLessThanOrEqual(SCHEMA_MAX_CHARS + 1);
    expect(s.line.endsWith('.')).toBe(true);
  });
});

describe('buildSchemaContext', () => {
  function querier() {
    const asked: { sql: string; params: unknown[] }[] = [];
    const q: SqlQuerier = {
      query: async <Row>(sql: string, params: unknown[] = []) => {
        asked.push({ sql, params });
        if (/INFORMATION_SCHEMA\.TABLES/.test(sql)) return [{ TABLE_NAME: 'SupplyShipment' }, { TABLE_NAME: 'SupplyShipmentLine' }, { TABLE_NAME: 'Supplier' }] as Row[];
        if (/INFORMATION_SCHEMA\.COLUMNS/.test(sql)) return LINE_COLUMNS.filter((c) => String(params[1]).split(',').includes(c.TABLE_NAME)) as Row[];
        if (/KEY_COLUMN_USAGE/.test(sql)) return LINE_KEYS.filter((k) => String(params[1]).split(',').includes(k.TABLE_NAME)) as Row[];
        return [] as Row[];
      },
    };
    return { q, asked };
  }

  it('the tables given, of the fields, and named in the question, in SCO’s spelling, once each', async () => {
    const { q, asked } = querier();
    const s = await buildSchemaContext(q, { tables: ['SC_Data.SupplyShipment', 'supplier'], fields: ['supplyshipmentline.quantityShipped'], text: 'this SupplyShipment' });
    expect(s.tables).toEqual(['SC_Data.SupplyShipment', 'SC_Data.SupplyShipmentLine']); // Supplier has no columns in this fake
    expect(asked.find((a) => /INFORMATION_SCHEMA\.COLUMNS/.test(a.sql))!.params).toEqual(['SC_Data', 'SupplyShipment,Supplier,SupplyShipmentLine']);
    expect(s.line).toContain('SC_Data.SupplyShipmentLine.quantityShipped (numeric)');
    expect(s.line).toContain('references SC_Data.SupplyShipment.uid');
  });

  it(`at most ${SCHEMA_MAX_TABLES} tables; nothing to look at, no column query`, async () => {
    const { q, asked } = querier();
    await buildSchemaContext(q, { tables: Array.from({ length: 15 }, (_v, i) => `T${i}`), fields: [], text: '' });
    expect(String(asked.find((a) => /INFORMATION_SCHEMA\.COLUMNS/.test(a.sql))!.params[1]).split(',')).toHaveLength(SCHEMA_MAX_TABLES);
    const none = querier();
    expect(await buildSchemaContext(none.q, { tables: ['not a table'], fields: [], text: 'nothing here' })).toEqual({ line: '', tables: [], unknown: [] });
    expect(none.asked.some((a) => /INFORMATION_SCHEMA\.COLUMNS/.test(a.sql))).toBe(false);
  });
});

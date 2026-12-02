/**
 * sco_generate_node_sql's failure answer tells the Workbench AI what to do next:
 * write the SQL itself (workbenchSql) when the SQL was the problem, fix the input
 * first when it was not (an unknown field, a broken tree, …).
 */
import { describe, it, expect, vi } from 'vitest';
import { processTools } from '../../src/tools/process-tools.js';
import type { ProcessRuntime } from '../../src/process/runtime.js';
import type { GenerateResult } from '../../src/process/api-models.js';

function call(result: GenerateResult, args: Record<string, unknown> = {}) {
  const generate = vi.fn(async () => result);
  const tools = processTools({ service: { generate } } as unknown as ProcessRuntime);
  const t = tools.find((x) => x.name === 'sco_generate_node_sql')!;
  return t.handler({ caseId: '1', nodeId: 'n2', question: 'q', shape: 'scalar', ...args } as never, undefined).then((r) => JSON.parse((r.content[0] as { text: string }).text));
}

const failed = (reason: string): GenerateResult => ({ ok: false, nodeId: 'n2', attempts: [], error: 'It failed.', reason });

describe('sco_generate_node_sql failure: what next', () => {
  it.each(['prepare', 'query-failed', 'answer-shape', 'not-equivalent', 'timeout', 'failed'])('%s: write the SQL yourself as workbenchSql', async (reason) => {
    const body = await call(failed(reason));
    expect(body.next).toMatch(/workbenchSql/);
  });

  it.each(['unknown-field', 'not-ancestor', 'template-yes-no', 'invalid-tree'])('%s: no SQL of its own — the input is fixed first', async (reason) => {
    expect((await call(failed(reason))).next).toBeUndefined();
  });

  it('its own SQL failed: correct that SQL', async () => {
    expect((await call(failed('prepare'), { workbenchSql: 'SELECT 1 AS answer' })).next).toBe('Fix the SQL from the error and call again with the corrected workbenchSql.');
  });
});

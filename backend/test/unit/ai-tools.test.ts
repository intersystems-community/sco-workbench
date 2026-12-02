import { describe, it, expect, afterEach } from 'vitest';
import { aiAssistantTools, AI_ASSISTANT_TOOL_NAMES } from '../../src/tools/ai-assistant-tools.js';
import { MemoryClient } from '../../src/ai-assistant/memory-client.js';
import type { IrisServices } from '../../src/iris/index.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function memoryAnswering(status: number, body: unknown): MemoryClient {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
  return new MemoryClient({ host: 'sco', port: 1, namespace: 'SC', user: 'u', password: 'p', retries: 1 });
}

/** An SCO with no AI Assistant: every SQL fails, the system classes are absent. */
const bareIris = {
  atelier: {
    query: async (sql: string) => {
      if (sql.includes('INFORMATION_SCHEMA')) return [];
      throw new Error('Table not found');
    },
  },
  native: { callValue: () => 0n },
} as unknown as IrisServices;

async function call(name: string, args: Record<string, unknown>, memory?: MemoryClient) {
  const t = aiAssistantTools(bareIris, memory).find((x) => x.name === name)!;
  const res = await t.handler(args as never, undefined as never);
  return { isError: res.isError === true, body: JSON.parse((res.content[0] as { text: string }).text) };
}

describe('aiAssistantTools', () => {
  it('exposes the four read-only tools, each annotated readOnlyHint', () => {
    const tools = aiAssistantTools(bareIris);
    expect(tools.map((t) => t.name)).toEqual([...AI_ASSISTANT_TOOL_NAMES]);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
  });

  it('descriptions say "SCO", never "IRIS" (user-visible)', () => {
    for (const t of aiAssistantTools(bareIris)) expect(t.description).not.toMatch(/\bIRIS\b/);
  });

  it('sco_ai_assistant_status on an SCO without the AI Assistant: ok, not configured, generation unavailable', async () => {
    const { isError, body } = await call('sco_ai_assistant_status', {});
    expect(isError).toBe(false);
    expect(body.sqlGenerationAvailable).toBe(false);
    expect(body.status.credentials.configured).toBe(false);
    expect(body.status.refresh.state).toBe('not-configured');
  });

  it('sco_search_memories: candidates from the list', async () => {
    const memory = memoryAnswering(200, [{ id: 'm1', document: 'Superduper products are Premium class A products.', username: '', isSystem: true, metadata: {} }]);
    const { body } = await call('sco_search_memories', { terms: ['superduper'] }, memory);
    expect(body).toMatchObject({ ok: true, available: true, total: 1, mode: 'all' });
    expect(body.candidates[0]).toMatchObject({ uid: 'm1', matchedTerms: ['superduper'] });
    expect(body.candidates[0].docSha).toMatch(/^[0-9a-f]{64}$/);
  });

  it('sco_search_memories without credentials: available:false (the skill continues), not a tool error', async () => {
    const memory = memoryAnswering(400, { Status: 'Error', Message: 'Please upload valid OpenAI credentials to manage memories.' });
    const { isError, body } = await call('sco_search_memories', { terms: ['x'] }, memory);
    expect(isError).toBe(false);
    expect(body).toMatchObject({ available: false, reason: 'not-configured', candidates: [] });
  });

  it('sco_search_entities on an SCO without the NER table: a clean tool error, not a crash', async () => {
    const { isError, body } = await call('sco_search_entities', { terms: ['acme'] }).catch((e) => ({ isError: true, body: e }));
    // The bare SCO has no NER table either, so the lexical query fails: a clean tool error.
    expect(isError).toBe(true);
    expect(body.ok).toBe(false);
  });

  it('sco_column_values rejects a column outside the data model as a tool error', async () => {
    const { isError, body } = await call('sco_column_values', { table: 'SC_Core_AI_Data.Credentials', column: 'apiKey' });
    expect(isError).toBe(true);
    expect(body.error).toMatch(/Only SC_Data/);
  });
});

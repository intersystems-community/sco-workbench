import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  MemoryClient,
  MemoryUnavailableError,
  docSha,
  editDistance,
  matchTerm,
  memoryDocShas,
  normaliseMemory,
  searchMemories,
  stem,
  type ScoMemory,
} from '../../src/ai-assistant/memory-client.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Seen {
  url: string;
  auth: string | null;
}

function stubFetch(answer: (url: string) => { status: number; body: unknown }): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, auth: new Headers(init?.headers).get('Authorization') });
    const { status, body } = answer(url);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  return seen;
}

/** Records as SCO's MemoryAPIImpl returns them (VectorTableRecord.model_dump). */
const SCO_RECORDS = [
  { id: 'm1', document: "Superduper products are products whose productCategory is 'Premium' and whose productClass is 'A'.", username: '', isSystem: true, metadata: {} },
  { id: 'm2', document: "Preferred carriers are carriers whose type is 'Contract'.", username: 'svc', isSystem: false, metadata: { source: 'ui' } },
  { id: 'm3', document: 'Inbound shipments are SupplyShipment records.', username: '', isSystem: true, metadata: {} },
];

function client(now: () => number = () => 0): MemoryClient {
  return new MemoryClient({ host: 'sco', port: 52773, namespace: 'SC', user: 'svc', password: 'pw', now, retries: 1 });
}

describe('MemoryClient', () => {
  it('GETs /api/{ns}/scai/v1/usermemories with basic auth and normalises the records', async () => {
    const seen = stubFetch(() => ({ status: 200, body: SCO_RECORDS }));
    const list = await client().list();
    expect(seen[0]!.url).toBe('http://sco:52773/api/SC/scai/v1/usermemories');
    expect(seen[0]!.auth).toBe(`Basic ${Buffer.from('svc:pw').toString('base64')}`);
    expect(list.map((m) => [m.uid, m.isSystem, m.userName])).toEqual([
      ['m1', true, ''],
      ['m2', false, 'svc'],
      ['m3', true, ''],
    ]);
    expect(list[0]!.docSha).toBe(docSha(SCO_RECORDS[0]!.document));
    expect(list[0]!.docSha).toMatch(/^[0-9a-f]{64}$/);
  });

  it('caches the list for 60 s, then reads it again', async () => {
    let t = 0;
    const seen = stubFetch(() => ({ status: 200, body: SCO_RECORDS }));
    const c = client(() => t);
    await c.list();
    t = 59_999;
    await c.list();
    expect(seen).toHaveLength(1);
    t = 60_000;
    await c.list();
    expect(seen).toHaveLength(2);
    c.invalidate();
    await c.list();
    expect(seen).toHaveLength(3);
  });

  it('concurrent first reads share one request', async () => {
    const seen = stubFetch(() => ({ status: 200, body: SCO_RECORDS }));
    const c = client();
    await Promise.all([c.list(), c.list(), c.list()]);
    expect(seen).toHaveLength(1);
  });

  it('a failed read is not cached', async () => {
    let fail = true;
    const seen = stubFetch(() => (fail ? { status: 500, body: { Status: 'Error' } } : { status: 200, body: SCO_RECORDS }));
    const c = client();
    await expect(c.list()).rejects.toBeInstanceOf(MemoryUnavailableError);
    fail = false;
    expect(await c.list()).toHaveLength(3);
    expect(seen).toHaveLength(2);
  });

  it('400 "upload valid OpenAI credentials" → not-configured, with the administrator hint', async () => {
    stubFetch(() => ({
      status: 400,
      body: { Status: 'Error', Message: 'Please upload valid OpenAI credentials to manage memories.' },
    }));
    const err = await client().list().catch((e) => e);
    expect(err).toBeInstanceOf(MemoryUnavailableError);
    expect(err.reason).toBe('not-configured');
    expect(err.message).toContain('SCO administrator');
    expect(err.message).not.toContain('IRIS');
  });

  it('401 / 403 → forbidden, naming the resource the service account needs', async () => {
    for (const status of [401, 403]) {
      stubFetch(() => ({ status, body: 'denied' }));
      const err = await client().list().catch((e) => e);
      expect(err.reason).toBe('forbidden');
      expect(err.message).toContain('SC_AI_Assistant_Personal_Memory_API:Read');
    }
  });

  it('a body that is not a list is a protocol error, not an empty memory', async () => {
    stubFetch(() => ({ status: 200, body: { Status: 'Error' } }));
    await expect(client().list()).rejects.toThrow(/not a list|other than a list/);
  });

  it('records without an id or a document are dropped', async () => {
    stubFetch(() => ({ status: 200, body: [{ id: '', document: 'x' }, { id: 'a' }, null, 'junk', SCO_RECORDS[0]] }));
    expect((await client().list()).map((m) => m.uid)).toEqual(['m1']);
  });

  it('getById: one memory, or null on 404; the id is URL-encoded', async () => {
    const seen = stubFetch((url) =>
      url.endsWith('/m2') ? { status: 200, body: SCO_RECORDS[1] } : { status: 404, body: { Status: 'Error', Message: 'No memory with id [x] was found.' } },
    );
    expect((await client().getById('m2'))?.document).toContain('Preferred carriers');
    expect(await client().getById('a/b c')).toBeNull();
    expect(seen[1]!.url).toBe('http://sco:52773/api/SC/scai/v1/usermemories/a%2Fb%20c');
    expect(await client().getById('  ')).toBeNull();
  });
});

describe('normaliseMemory', () => {
  it('accepts uid/userName spellings too, and non-object metadata becomes {}', () => {
    const m = normaliseMemory({ uid: 'u', document: 'd', userName: 'x', isSystem: 1, metadata: '[1]' });
    expect(m).toMatchObject({ uid: 'u', userName: 'x', isSystem: true, metadata: {} });
  });
});

describe('lexical pre-filter', () => {
  it('stem: plurals and tenses meet', () => {
    expect(stem('carriers')).toBe(stem('carrier'));
    expect(stem('delayed')).toBe(stem('delay'));
    expect(stem('categories')).toBe(stem('category'));
    expect(stem('boxes')).toBe(stem('box'));
    expect(stem('bus')).toBe('bus');
  });

  it('editDistance with an early exit', () => {
    expect(editDistance('superduper', 'superdoper')).toBe(1);
    expect(editDistance('kitten', 'sitting')).toBe(3);
    expect(editDistance('abc', 'abcdefgh', 2)).toBe(3);
  });

  const docWords = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

  it('exact phrase, stem, and fuzzy (only for terms of 6+ letters, distance ≤ 2)', () => {
    const words = docWords("Preferred carriers are carriers whose type is 'Contract'.");
    expect(matchTerm('preferred carrier', words)?.kind).toBe('stem');
    expect(matchTerm('Preferred Carriers', words)?.kind).toBe('exact');
    // A dropped letter stems the same; a transposition needs the fuzzy match.
    expect(matchTerm('prefered', words)?.kind).toBe('stem');
    expect(matchTerm('contarct', words)?.kind).toBe('fuzzy');
    // 5 letters: no fuzzy matching, so a 1-letter typo does not match.
    expect(matchTerm('typo', words)).toBeNull();
    expect(matchTerm('tipe', words)).toBeNull();
    // Distance 3 is too far even for a long term.
    expect(matchTerm('contraband', words)).toBeNull();
  });

  it('whole words only: "car" does not match "carriers"', () => {
    expect(matchTerm('car', docWords('Preferred carriers'))).toBeNull();
  });

  it('every word of a multi-word term must match', () => {
    expect(matchTerm('preferred supplier', docWords('Preferred carriers are …'))).toBeNull();
  });

  const many = (n: number): ScoMemory[] =>
    Array.from({ length: n }, (_, i) => normaliseMemory({ id: `x${String(i).padStart(3, '0')}`, document: `Filler memory number ${i}.`, isSystem: false })!);

  it('≤ 50 memories: ALL are returned (matches first), so the skill can catch synonyms', () => {
    const memories = [...many(10), ...SCO_RECORDS.map((r) => normaliseMemory(r)!)];
    const r = searchMemories(memories, ['superduper']);
    expect(r).toMatchObject({ total: 13, mode: 'all' });
    expect(r.candidates).toHaveLength(13);
    expect(r.candidates[0]!.uid).toBe('m1');
    expect(r.candidates[0]!.matchedTerms).toEqual(['superduper']);
    expect(r.candidates[1]!.matchedTerms).toEqual([]);
  });

  it('> 50 memories: only matching candidates, top 20, ranked by terms matched then quality', () => {
    const hits = Array.from({ length: 25 }, (_, i) =>
      normaliseMemory({ id: `h${String(i).padStart(2, '0')}`, document: `Preferred carrier rule ${i}.`, isSystem: false })!,
    );
    const both = normaliseMemory({ id: 'zz', document: 'Superduper products ship with preferred carriers.', isSystem: false })!;
    const r = searchMemories([...many(60), ...hits, both], ['preferred carrier', 'superduper']);
    expect(r.mode).toBe('filtered');
    expect(r.total).toBe(86);
    expect(r.candidates).toHaveLength(20);
    expect(r.candidates[0]!.uid).toBe('zz');
    expect(r.candidates.every((c) => c.matchedTerms.length > 0)).toBe(true);
  });

  it('> 50 memories and no match → no candidates (but the total is reported)', () => {
    expect(searchMemories(many(51), ['blorf'])).toEqual({ total: 51, mode: 'filtered', candidates: [] });
  });

  it('ties: system memories first, then by uid (deterministic)', () => {
    const a = normaliseMemory({ id: 'b', document: 'Hot lane means priority.', isSystem: false })!;
    const b = normaliseMemory({ id: 'a', document: 'Hot lane means priority.', isSystem: false })!;
    const c = normaliseMemory({ id: 'c', document: 'Hot lane means priority.', isSystem: true })!;
    expect(searchMemories([a, b, c], ['hot lane']).candidates.map((m) => m.uid)).toEqual(['c', 'a', 'b']);
  });

  it('blank and duplicate terms are ignored', () => {
    const r = searchMemories([normaliseMemory(SCO_RECORDS[0])!], ['  ', 'superduper', 'superduper']);
    expect(r.candidates[0]!.matches).toHaveLength(1);
  });
});

describe('memoryDocShas (deploy plan re-confirm check)', () => {
  it('maps each found uid to its sha; a deleted uid is absent; duplicates and blanks are ignored', async () => {
    const seen = stubFetch((url) =>
      url.endsWith('/m2') ? { status: 200, body: SCO_RECORDS[1] } : { status: 404, body: { Status: 'Error' } },
    );
    const shas = await memoryDocShas(client(), ['m2', 'gone', 'm2', ' ']);
    expect([...shas.entries()]).toEqual([['m2', docSha(SCO_RECORDS[1]!.document)]]);
    expect(seen).toHaveLength(2);
  });

  it('cannot read memories at all → throws (cannot check is not deleted)', async () => {
    stubFetch(() => ({ status: 400, body: { Message: 'Please upload valid OpenAI credentials to manage memories.' } }));
    await expect(memoryDocShas(client(), ['m1'])).rejects.toBeInstanceOf(MemoryUnavailableError);
  });
});

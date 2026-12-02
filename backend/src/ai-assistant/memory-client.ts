/**
 * SCO AI memory lookup (design §10.2.1): `GET /api/{ns}/scai/v1/usermemories` —
 * every system memory plus the Workbench service account's own — cached for 60 s,
 * then narrowed in the backend by a deterministic lexical pre-filter. The skill
 * reads the candidates and decides whether one defines the term (a semantic
 * judgement, which is the LLM's job).
 *
 * Verified against SCO's MemoryAPIImpl / SCOIRISVector.get_user_documents: the
 * records are `{ id, document, username, isSystem, metadata }`; without enabled AI
 * credentials every call answers 400 "Please upload valid OpenAI credentials to
 * manage memories."; an unknown id answers 404.
 */
import { createHash } from 'node:crypto';
import { irisFetch, redact, safeText } from '../iris/http.js';
import { IrisProtocolError } from '../iris/iris-error.js';
import type { Env } from '../config/env.js';

export interface MemoryClientConfig {
  host: string;
  port: number;
  namespace: string;
  user: string;
  password: string;
  prefix?: string;
  timeoutMs?: number;
  retries?: number;
  /** Cache lifetime of the memory list (default 60 s). */
  cacheMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}

/** One SCO AI memory, normalised. */
export interface ScoMemory {
  uid: string;
  document: string;
  userName: string;
  isSystem: boolean;
  metadata: Record<string, unknown>;
  /** sha256 of the document — what a node's memoryRefs record (design §10.2.1). */
  docSha: string;
}

export type MemoryErrorReason = 'not-configured' | 'forbidden' | 'unavailable';

/** Memory lookup failed; the skill says so and continues with the catalog and the user. */
export class MemoryUnavailableError extends Error {
  constructor(
    message: string,
    readonly reason: MemoryErrorReason,
  ) {
    super(message);
    this.name = 'MemoryUnavailableError';
  }
}

export const MEMORY_CACHE_MS = 60_000;

const NOT_CONFIGURED_MESSAGE =
  "The SCO AI Assistant isn't configured, so SCO AI memories can't be read. Ask your SCO administrator to upload the Azure OpenAI credentials.";

export function docSha(document: string): string {
  return createHash('sha256').update(document, 'utf8').digest('hex');
}

/** Normalise one record from SCO (tolerates `uid`/`id` and `userName`/`username`). */
export function normaliseMemory(raw: unknown): ScoMemory | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const uid = String(r.id ?? r.uid ?? '').trim();
  const document = typeof r.document === 'string' ? r.document : '';
  if (!uid || !document) return null;
  const meta = r.metadata;
  return {
    uid,
    document,
    userName: String(r.username ?? r.userName ?? ''),
    isSystem: r.isSystem === true || r.isSystem === 1 || r.isSystem === '1',
    metadata: meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {},
    docSha: docSha(document),
  };
}

export class MemoryClient {
  private readonly base: string;
  private readonly authHeader: string;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private cache: { at: number; memories: ScoMemory[] } | null = null;
  private inflight: Promise<ScoMemory[]> | null = null;

  constructor(private readonly config: MemoryClientConfig) {
    const prefix = config.prefix ? `/${config.prefix.replace(/^\/+|\/+$/g, '')}` : '';
    this.base = `http://${config.host}:${config.port}${prefix}/api/${encodeURIComponent(config.namespace)}/scai/v1`;
    this.authHeader = 'Basic ' + Buffer.from(`${config.user}:${config.password}`).toString('base64');
    this.cacheMs = config.cacheMs ?? MEMORY_CACHE_MS;
    this.now = config.now ?? Date.now;
  }

  static fromEnv(env: Env): MemoryClient {
    return new MemoryClient({
      host: env.SCO_HOST,
      port: env.SCO_WEB_PORT,
      namespace: env.SCO_NAMESPACE,
      user: env.SCO_USER,
      password: env.SCO_PASSWORD,
      prefix: env.SCO_WEB_PREFIX,
      timeoutMs: env.SCO_HTTP_TIMEOUT_MS,
      retries: env.SCO_HTTP_RETRIES,
    });
  }

  /** Every memory the service account can see (system + its own), cached for 60 s. */
  async list(): Promise<ScoMemory[]> {
    if (this.cache && this.now() - this.cache.at < this.cacheMs) return this.cache.memories;
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        const body = await this.get('/usermemories');
        if (!Array.isArray(body)) {
          throw new IrisProtocolError('SCO answered the memory list with something other than a list.');
        }
        const memories = body.map(normaliseMemory).filter((m): m is ScoMemory => m !== null);
        this.cache = { at: this.now(), memories };
        return memories;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  /** One memory by uid (same scope as the list), or null when SCO has none with that id. Not cached. */
  async getById(uid: string): Promise<ScoMemory | null> {
    const id = uid.trim();
    if (!id) return null;
    const body = await this.get(`/usermemories/${encodeURIComponent(id)}`, true);
    return body === null ? null : normaliseMemory(body);
  }

  /** Drop the cached list (after a memory was created elsewhere, or in tests). */
  invalidate(): void {
    this.cache = null;
  }

  private async get(path: string, notFoundIsNull = false): Promise<unknown> {
    const url = `${this.base}${path}`;
    const res = await irisFetch(
      url,
      { method: 'GET', headers: { Authorization: this.authHeader, Accept: 'application/json', Connection: 'close' } },
      { timeoutMs: this.config.timeoutMs, attempts: this.config.retries, retryOn5xx: true, op: 'SCO AI memory request' },
    );
    if (res.status === 404 && notFoundIsNull) return null;
    if (!res.ok) {
      const text = await safeText(res);
      if (res.status === 400 && /credential/i.test(text)) {
        throw new MemoryUnavailableError(NOT_CONFIGURED_MESSAGE, 'not-configured');
      }
      if (res.status === 401 || res.status === 403) {
        throw new MemoryUnavailableError(
          'The Workbench SCO user may not read SCO AI memories (it needs SC_AI_Assistant_Personal_Memory_API:Read).',
          'forbidden',
        );
      }
      throw new MemoryUnavailableError(
        `SCO answered ${res.status} to the memory request (${redact(url)}): ${text.slice(0, 200)}`,
        'unavailable',
      );
    }
    try {
      return await res.json();
    } catch (err) {
      throw new IrisProtocolError(`SCO answered the memory request with a non-JSON body (${redact(url)}).`, { cause: err });
    }
  }
}

// ── Deterministic pre-filter ────────────────────────────────────────────

export type MatchKind = 'exact' | 'stem' | 'fuzzy';

export interface TermMatch {
  term: string;
  kind: MatchKind;
  /** The word (or phrase) of the memory that matched. */
  matched: string;
}

export interface MemoryCandidate extends ScoMemory {
  matchedTerms: string[];
  matches: TermMatch[];
}

export interface MemorySearchResult {
  /** All memories the service account can see. */
  total: number;
  /** 'all': the list was small enough to return whole (≤ returnAllUpTo); 'filtered': top candidates only. */
  mode: 'all' | 'filtered';
  candidates: MemoryCandidate[];
}

export interface MemorySearchOptions {
  /** Candidates returned when filtering (default 20). */
  top?: number;
  /** Return every memory when there are at most this many (default 50). */
  returnAllUpTo?: number;
}

export const FUZZY_MIN_LENGTH = 6;
export const FUZZY_MAX_DISTANCE = 2;

const WORD = /[\p{L}\p{N}]+/gu;

function words(text: string): string[] {
  return text.toLowerCase().match(WORD) ?? [];
}

/** A light English stem: enough for plural/tense variants ("carriers" ~ "carrier", "delayed" ~ "delay"). */
export function stem(word: string): string {
  const w = word.toLowerCase();
  if (w.length <= 3) return w;
  const rules: [RegExp, string][] = [
    [/ies$/, 'y'],
    [/(ss|sh|ch|x|z)es$/, '$1'],
    [/([^s])s$/, '$1'],
    [/ied$/, 'y'],
    [/([a-z]{3,})ed$/, '$1'],
    [/([a-z]{3,})ing$/, '$1'],
    [/([a-z]{3,})ly$/, '$1'],
  ];
  for (const [re, rep] of rules) {
    if (re.test(w)) return w.replace(re, rep).replace(/(.)\1$/, '$1');
  }
  return w;
}

/** Levenshtein distance with an early exit above `max`. */
export function editDistance(a: string, b: string, max = Number.POSITIVE_INFINITY): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      cur.push(v);
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

/** How one term matches one memory's words, best kind first; null when it does not. */
export function matchTerm(term: string, docWords: readonly string[]): TermMatch | null {
  const tw = words(term);
  if (!tw.length) return null;
  const docText = ` ${docWords.join(' ')} `;
  if (docText.includes(` ${tw.join(' ')} `)) return { term, kind: 'exact', matched: tw.join(' ') };
  // Every word of the term must match some word of the memory (stem, or fuzzy for long words).
  let kind: MatchKind = 'stem';
  const matched: string[] = [];
  for (const w of tw) {
    const ws = stem(w);
    const byStem = docWords.find((d) => d === w || stem(d) === ws);
    if (byStem) {
      matched.push(byStem);
      continue;
    }
    if (w.length >= FUZZY_MIN_LENGTH) {
      const byFuzzy = docWords.find(
        (d) => d.length >= FUZZY_MIN_LENGTH - FUZZY_MAX_DISTANCE && editDistance(w, d, FUZZY_MAX_DISTANCE) <= FUZZY_MAX_DISTANCE,
      );
      if (byFuzzy) {
        matched.push(byFuzzy);
        kind = 'fuzzy';
        continue;
      }
    }
    return null;
  }
  return { term, kind, matched: matched.join(' ') };
}

const KIND_WEIGHT: Record<MatchKind, number> = { exact: 3, stem: 2, fuzzy: 1 };

/**
 * Rank memories by how many terms they match (then by match quality, system
 * memories first, then uid). Small lists (≤ returnAllUpTo) are returned whole so
 * the skill can also catch synonyms the lexical filter misses; otherwise the top
 * matching candidates. Pure.
 */
export function searchMemories(
  memories: readonly ScoMemory[],
  terms: readonly string[],
  options: MemorySearchOptions = {},
): MemorySearchResult {
  const top = options.top ?? 20;
  const returnAllUpTo = options.returnAllUpTo ?? 50;
  const cleanTerms = [...new Set(terms.map((t) => t.trim()).filter(Boolean))];
  const scored = memories.map((m) => {
    const docWords = words(m.document);
    const matches = cleanTerms.map((t) => matchTerm(t, docWords)).filter((x): x is TermMatch => x !== null);
    const quality = matches.reduce((s, x) => s + KIND_WEIGHT[x.kind], 0);
    const candidate: MemoryCandidate = { ...m, matchedTerms: matches.map((x) => x.term), matches };
    return { candidate, count: matches.length, quality };
  });
  const ranked = [...scored].sort(
    (a, b) =>
      b.count - a.count ||
      b.quality - a.quality ||
      Number(b.candidate.isSystem) - Number(a.candidate.isSystem) ||
      a.candidate.uid.localeCompare(b.candidate.uid),
  );
  if (memories.length <= returnAllUpTo) {
    return { total: memories.length, mode: 'all', candidates: ranked.map((s) => s.candidate) };
  }
  return {
    total: memories.length,
    mode: 'filtered',
    candidates: ranked.filter((s) => s.count > 0).slice(0, top).map((s) => s.candidate),
  };
}

/**
 * The current docSha of each memory uid, for the deploy plan's re-confirm check
 * (design §12.3): re-reads each with GET /usermemories/{id}. A uid that SCO no
 * longer has (deleted, or not visible to the service account) is ABSENT from the
 * map. Throws MemoryUnavailableError when memories cannot be read at all (no
 * credentials, no permission) — "cannot check" is not "deleted".
 */
export async function memoryDocShas(client: MemoryClient, uids: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(uids.map((u) => u.trim()).filter(Boolean))];
  const found = await Promise.all(unique.map(async (uid) => [uid, await client.getById(uid)] as const));
  return new Map(found.filter(([, m]) => m !== null).map(([uid, m]) => [uid, m!.docSha]));
}

/** `memoryDocShas` bound to the shared client of this SCO target. */
export function memoryShaLookup(env: Env): (uids: string[]) => Promise<Map<string, string>> {
  return (uids) => memoryDocShas(sharedMemoryClient(env), uids);
}

let shared: { key: string; client: MemoryClient } | null = null;

/** One client per SCO target, so the routes and the tools share its 60 s cache. */
export function sharedMemoryClient(env: Env): MemoryClient {
  const key = `${env.SCO_HOST}:${env.SCO_WEB_PORT}/${env.SCO_WEB_PREFIX ?? ''}/${env.SCO_NAMESPACE}/${env.SCO_USER}`;
  if (!shared || shared.key !== key) shared = { key, client: MemoryClient.fromEnv(env) };
  return shared.client;
}

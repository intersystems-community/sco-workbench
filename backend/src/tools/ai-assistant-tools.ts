import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { IrisServices } from '../iris/index.js';
import { loadEnv } from '../config/env.js';
import { readAiAssistantStatus, assistantUsable } from '../ai-assistant/ai-readiness-ops.js';
import { MemoryUnavailableError, searchMemories, sharedMemoryClient, type MemoryClient } from '../ai-assistant/memory-client.js';
import { columnValues, searchEntities } from '../ai-assistant/entity-search.js';
import { ok, guard } from './result.js';
import { askDataQuestion, type DataQueryDeps } from '../ai-assistant/data-query.js';
import { AssistantSqlGenerator } from '../process/sql/assistant-generator.js';

/** The memory client to use: injected (tests), or the shared one for this SCO target. */
type MemorySource = () => MemoryClient;

/**
 * Read-only SCO AI Assistant tools (design §10.2, §14.5, §15.2): readiness,
 * memory definitions, named entities, column values — for business-process
 * design — and a data question for the data-query skill. None of them changes
 * anything in SCO, so all are usable in Guided mode.
 */
export function aiAssistantTools(iris: IrisServices, memory?: MemoryClient, ask?: DataQueryDeps['ask']) {
  const memorySource: MemorySource = memory ? () => memory : () => sharedMemoryClient(loadEnv());
  const askAssistant: DataQueryDeps['ask'] = ask ?? ((text) => new AssistantSqlGenerator(iris.native).runRaw(text));

  const status = tool(
    'sco_ai_assistant_status',
    "Read the SCO AI Assistant's readiness: whether its package is installed in SCO, whether its credentials are configured and enabled (non-secret fields " +
      'only), the AI context index (DDL and named-entity row counts, when last indexed, system memories), the ' +
      "automatic AI context refresh (up-to-date, pending, running, failed, not-configured, with the last runs), and " +
      'the Workbench system-class version. Call it before generating decision SQL. `setup` says what is missing: ' +
      '"not-installed" (the SCO AI Assistant package is not in SCO — an SCO administrator installs it, then adds the ' +
      'Azure OpenAI credentials) or "not-configured" (installed, but no enabled Azure OpenAI credentials — an SCO ' +
      'administrator adds them); either way it cannot write SQL (template and manual SQL still work). Never ask ' +
      'for or echo API keys. Read-only.',
    {},
    async () =>
      guard(async () => {
        const s = await readAiAssistantStatus({ sql: iris.atelier, native: iris.native });
        const setup = !s.credentials.installed ? 'not-installed' : assistantUsable(s) ? 'ready' : 'not-configured';
        return ok({ status: s, sqlGenerationAvailable: setup === 'ready', setup });
      }),
    { annotations: { title: 'SCO AI Assistant status', readOnlyHint: true } },
  );

  const memories = tool(
    'sco_search_memories',
    'Look up SCO AI memories (system memories plus the Workbench account\'s own) that may DEFINE the user\'s terms ' +
      '("superduper", "preferred carrier"). The backend pre-filters lexically (whole word, stem, and fuzzy for terms ' +
      'of 6+ letters) and returns the top 20 candidates with their full text — or every memory when there are 50 or ' +
      'fewer, so you can also spot synonyms. YOU decide whether a candidate defines the term; if one does, inline it ' +
      'verbatim in the precise question, record its uid and docSha as a memoryRef, and tell the user which memory you ' +
      'applied. A memory never overrides the data model. If memories are unavailable, say so and continue. Read-only.',
    {
      terms: z
        .array(z.string().min(1).max(200))
        .min(1)
        .max(20)
        .describe('The words or phrases from the decision to look up, e.g. ["superduper", "preferred carrier"].'),
    },
    async ({ terms }) =>
      guard(async () => {
        try {
          const list = await memorySource().list();
          return ok({ available: true, ...searchMemories(list, terms) });
        } catch (err) {
          if (err instanceof MemoryUnavailableError) {
            return ok({ available: false, reason: err.reason, message: err.message, total: 0, candidates: [] });
          }
          throw err;
        }
      }),
    { annotations: { title: 'Search SCO AI memories', readOnlyHint: true } },
  );

  const entities = tool(
    'sco_search_entities',
    'Find how the names, statuses, types and places the user mentions ("Acme", "delayed", "the Boston warehouse") ' +
      'are SPELLED in SCO data and in which table and column — the same named-entity search the SCO AI Assistant ' +
      'uses, with scores; it falls back to exact/prefix matching when embeddings are unavailable, and drops values ' +
      'no longer in their column. Each term comes back classified: clear (use `best.value`, quoted exactly as ' +
      'stored), same-column or cross-column (ask_user_question with the given options), or none (try ' +
      'sco_column_values and the catalog, then ask). Put the stored value verbatim in the precise question and record ' +
      'it as an entityRef. It only says how a value is spelled — never add a condition the user did not ask for. ' +
      'Covers only SCO\'s indexed master-data columns. Read-only.',
    {
      terms: z.array(z.string().min(1).max(200)).min(1).max(10).describe('The words to look up, e.g. ["acme", "delayed"].'),
      table: z.string().optional().describe('Only this table, e.g. "SC_Data.Supplier".'),
      column: z.string().optional().describe('Only this column, e.g. "name".'),
    },
    async ({ terms, table, column }) =>
      guard(async () => {
        const result = await searchEntities({ native: iris.native, sql: iris.atelier }, { terms, table, column });
        return ok({ ...result });
      }),
    { annotations: { title: 'Search SCO named entities', readOnlyHint: true } },
  );

  const values = tool(
    'sco_column_values',
    'List up to 50 distinct values actually stored in one column of an SCO data-model table, spelled exactly as ' +
      'stored — for columns the named-entity index does not cover (custom attributes, transportMode, …), to map the ' +
      "user's words onto real values and to offer them as options. The table and column must exist in the data " +
      'model (SC_Data). `search` keeps values starting with it. Read-only.',
    {
      table: z.string().min(1).describe('The SQL table, e.g. "SC_Data.SupplyShipment" (or just "SupplyShipment").'),
      column: z.string().min(1).describe('The column, e.g. "transportMode".'),
      search: z.string().max(200).optional().describe('Optional prefix, e.g. "Del".'),
    },
    async ({ table, column, search }) =>
      guard(async () => {
        const result = await columnValues(iris.atelier, { table, column, search });
        return ok({ ...result, count: result.values.length });
      }),
    { annotations: { title: 'Distinct column values', readOnlyHint: true } },
  );

  const dataQuestion = tool(
    'sco_ask_data_question',
    'Ask the SCO AI Assistant a question about the data in SCO (the data-query skill): it writes ONE read-only SQL ' +
      'SELECT, runs it in SCO and summarises the result. Send the REFINED question — objects, fields, stored values ' +
      'spelled as stored, time range, grouping — never the raw first wording. Returns, per query it ran: the SQL, ' +
      'sqlSummary (what the SQL does, in plain words), dataSummary (the answer in plain words), the columns, up to 50 ' +
      'rows and the total row count, and a read-only check of the SQL; or `clarification` when the assistant asked a ' +
      'question back; or `configured:false` when its Azure OpenAI credentials are not set up — then warn the user and ' +
      'do not retry. It can take one to several minutes. It reads SCO data only; it changes nothing.',
    {
      question: z.string().trim().min(3).max(2000).describe('The refined question, e.g. "How many SupplyShipments with status \'Shipped\' are past their committedTimeOfArrival, by supplierId?"'),
    },
    async ({ question }) =>
      guard(async () => {
        const out = await askDataQuestion({ sql: iris.atelier, ask: askAssistant }, { question });
        return ok({ ...out });
      }),
    { annotations: { title: 'Ask the SCO AI Assistant a data question', readOnlyHint: true } },
  );

  return [status, memories, entities, values, dataQuestion];
}

/** The tool names, for the registry lists (all read-only lookups). */
export const AI_ASSISTANT_TOOL_NAMES = [
  'sco_ai_assistant_status',
  'sco_search_memories',
  'sco_search_entities',
  'sco_column_values',
  'sco_ask_data_question',
] as const;

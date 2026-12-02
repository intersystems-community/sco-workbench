/**
 * /api/processes — the no-code issue-analysis business processes (design §15.3).
 * MUST be in LOCAL_API_PREFIXES (iris-proxy.ts) or every route is forwarded to
 * SCO and 404s. HTTP ↔ service translation only; the logic is in src/process.
 */
import { EXAMPLE_KEYS, type ExampleKey } from '../process/example-processes.js';
import { nodeParameters } from '../process/node-parameters.js';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { ProcessRuntime } from '../process/runtime.js';
import { toIrisError } from '../iris/normalize-error.js';
import { isIrisError, NotFoundError, ValidationError } from '../iris/iris-error.js';
import { readAnalysisTrace, readRuns } from '../iris/run-trace-ops.js';
import { generateProcessClass, processClassNames } from '../process/process-generator.js';
import { SYSTEM_VERSION } from '../process/system-classes.js';
import type { GenerateRequestBody, RevisionSnapshot, RevisionSummary } from '../process/api-models.js';
import { NODE_ID_PATTERN } from '../process/process-definition.model.js';
import { listWorkflowUsers } from '../process/workflow-users.js';
import { scoOffsetMinutes } from '../util/sco-time.js';
import { createTestIssue, decideTestIssue, deleteTestIssue, listTestIssues, rerunTestIssue } from '../process/test-issues.js';

type Handler = (req: Request, res: Response) => Promise<unknown> | unknown;

/** Run a handler; typed errors pass through, anything else is normalized as an SCO error. */
function wrap(op: string, fn: Handler) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent) res.json(out);
    } catch (err) {
      next(isIrisError(err) ? err : toIrisError(err, { op }));
    }
  };
}

function nodeIdOf(req: Request): string {
  const id = String(req.params.nodeId);
  if (!NODE_ID_PATTERN.test(id)) throw new ValidationError(`"${id}" is not a node id.`);
  return id;
}

const orderSchema = z.object({ column: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/), dir: z.enum(['asc', 'desc']) });
const cmpSchema = z.enum(['>', '>=', '=', '<=', '<']);
const aggregateSchema = z.union([
  z.object({ fn: z.literal('exists') }),
  z.object({ fn: z.literal('count'), op: cmpSchema, value: z.number().int().min(0) }),
  z.object({ fn: z.enum(['count', 'sum', 'min', 'max', 'avg']), column: z.string().optional(), emptyAs: z.union([z.literal(0), z.literal('undetermined')]).optional() }),
]);
const quantifierSchema = z.union([z.enum(['any', 'all', 'none']), z.object({ count: z.object({ op: cmpSchema, value: z.number().int().min(0) }) })]);
const clauseSchema = z.object({
  text: z.string().min(1).max(300),
  question: z.string().max(2000).default(''),
  shape: z.enum(['set', 'scalar', 'template', 'composed']),
  columns: z.array(z.string()).max(30).optional(),
  aggregate: aggregateSchema.optional(),
  orderBy: z.array(orderSchema).max(5).optional(),
  field: z.string().optional(),
  over: z.string().optional(),
  quantifier: quantifierSchema.optional(),
  manualSql: z.string().max(20000).optional(),
  workbenchSql: z.string().max(20000).optional(),
});
export const generateBodySchema = z.object({
  question: z.string().trim().min(1).max(2000),
  tables: z
    .array(z.string().trim().min(1).max(128))
    .max(12)
    .optional()
    .describe('The SCO tables the question uses, as you mapped them in the data model (e.g. ["SupplyShipmentLine", "SC_Data.Supplier"]).'),
  fields: z
    .array(z.string().trim().min(1).max(160))
    .max(30)
    .optional()
    .describe(
      'The exact columns the question uses, as Table.column (e.g. ["SupplyShipmentLine.quantityShipped", "SupplyShipmentLine.supplyShipmentId"]). ' +
        'Checked against SCO first, then named in the request with the joining foreign keys, because the SCO AI Assistant\'s own schema context ' +
        'leaves out empty tables\' and columns\' names.',
    ),
  interpretation: z
    .string()
    .max(1000)
    .optional()
    .describe('One plain sentence restating the decision for the user, shown under Decision details. Give it on every call — after feedback, the revised one; without it the previous one (same question) or the question is shown.'),
  label: z.string().max(120).optional(),
  variableName: z.string().max(40).optional(),
  shape: z.enum(['set', 'scalar', 'template', 'composed', 'compound']),
  columns: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/)).max(30).optional(),
  aggregate: aggregateSchema.optional(),
  orderBy: z.array(orderSchema).max(5).optional(),
  field: z.string().optional(),
  over: z.string().optional(),
  quantifier: quantifierSchema.optional(),
  conditionColumn: z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/).optional(),
  clauses: z.array(clauseSchema).min(2).max(6).optional(),
  combine: z.string().max(200).optional(),
  refersTo: z.array(z.string().regex(NODE_ID_PATTERN)).max(12).optional(),
  manualSql: z.string().max(20000).optional(),
  workbenchSql: z
    .string()
    .max(20000)
    .optional()
    .describe(
      'Only after sco_generate_node_sql failed for this question: the SQL you wrote yourself from the data model, in the same form the SCO AI ' +
        'Assistant writes (the preview record\'s uid and values literally, or :markers). It is checked exactly like generated SQL.',
    ),
  record: z.string().max(256).optional(),
  asOf: z.string().max(40).optional(),
  exampleRecord: z.string().max(256).optional(),
  feedback: z.string().max(2000).optional(),
  memoryRefs: z.array(z.object({ uid: z.string(), docSha: z.string(), excerpt: z.string().max(500) })).max(20).optional(),
  entityRefs: z
    .array(z.object({ term: z.string(), table: z.string(), column: z.string(), value: z.string(), score: z.number().optional() }))
    .max(30)
    .optional(),
});

export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) {
    const first = r.error.issues[0];
    throw new ValidationError(`Invalid request${first ? ` at ${first.path.join('.') || 'body'}: ${first.message}` : ''}.`);
  }
  return r.data;
}

function revisionSummary(r: { rev: number; deployedAt: string; sourceSha: string; systemVersion: number; poolSize: number; sqlGenerator: string }): RevisionSummary {
  return { rev: r.rev, deployedAt: r.deployedAt, sourceSha: r.sourceSha, systemVersion: r.systemVersion, poolSize: r.poolSize, sqlGenerator: r.sqlGenerator as RevisionSummary['sqlGenerator'] };
}

export function createProcessRouter(rt: ProcessRuntime): Router {
  const router = Router();
  const { service, executor } = rt;

  router.get(
    '/',
    wrap('list processes', async (req) => {
      await service.checkInSco();
      return {
      processes: service.list({
        bindingType: typeof req.query.bindingType === 'string' ? req.query.bindingType : undefined,
        deployed: req.query.deployed === '1' || req.query.deployed === 'true',
      }),
      };
    }),
  );
  router.post('/', wrap('create process', (req, res) => {
    res.status(201);
    return { process: service.create(req.body?.definition) };
  }));
  // The sample process (sample-process.ts), e.g. after the seeded one was deleted.
  router.post('/sample', wrap('create sample process', (req, res) => {
    const body = parseBody(z.object({ itemName: z.string().trim().min(1).max(128).optional() }), req.body ?? {});
    const process = service.createSample(body.itemName);
    res.status(201);
    return { process };
  }));
  // One of the intro's example decision trees, read-only (created the first time it is opened).
  router.post('/examples/:key', wrap('open example process', (req) => {
    const key = String(req.params.key);
    if (!(EXAMPLE_KEYS as readonly string[]).includes(key)) throw new NotFoundError(`There is no example "${key}".`);
    return { process: service.openExample(key as ExampleKey) };
  }));
  router.post('/validate', wrap('validate process', (req) => ({ validation: service.validate(req.body?.definition, typeof req.body?.id === 'string' ? req.body.id : undefined) })));

  // Catalog (declared before /:id)
  // SCO's local clock, so the editor's reference time starts at SCO's now, not the browser's.
  router.get('/meta/sco-now', wrap('read SCO time', async () => {
    const now = await service.scoNow();
    return { now, offsetMinutes: scoOffsetMinutes(now, Date.now()) };
  }));
  // Who workflow tasks can go to: the workflow role's members, the current user first.
  router.get('/meta/workflow-users', wrap('list workflow users', async () => listWorkflowUsers(service.iris.atelier, await rt.workflowUser())));
  router.get('/meta/object-types', wrap('list object types', async () => ({ types: await service.objectTypes() })));
  router.get('/meta/properties', wrap('list properties', async (req) => ({ properties: await service.properties(String(req.query.type ?? '')) })));
  router.get(
    '/meta/records',
    wrap('list records', async (req) => service.records(String(req.query.type ?? ''), String(req.query.search ?? ''), Number(req.query.limit ?? 20) || 20)),
  );
  router.post('/system/upgrade', wrap('upgrade system classes', () => executor.upgradeSystemClasses()));

  // Just the count of its issues waiting for a decision: the editor's Test tab badge polls it.
  router.get('/:id/waiting-decisions', wrap('count waiting decisions', async (req) => {
    const id = String(req.params.id);
    service.get(id); // 404 for a process that does not exist
    return { count: await service.waitingDecisions(id) };
  }));
  router.get('/:id', wrap('get process', async (req) => {
    await service.checkInSco();
    const id = String(req.params.id);
    const process = service.get(id);
    return { process: { ...process, waitingDecisions: await service.waitingDecisions(id) } };
  }));
  router.put('/:id', wrap('save process', (req) => ({ process: service.update(String(req.params.id), req.body?.definition) })));
  // ?clearDependencies=true|false: the user's answer when the delete plan lists KPIs or open issues.
  router.delete(
    '/:id',
    wrap('delete process', (req) => {
      const q = parseBody(z.object({ clearDependencies: z.enum(['true', 'false']).optional() }), req.query);
      return executor.delete(String(req.params.id), q.clearDependencies === undefined ? {} : { clearDependencies: q.clearDependencies === 'true' });
    }),
  );
  router.get('/:id/delete-plan', wrap('plan delete', (req) => executor.deletePlan(String(req.params.id))));
  router.post(
    '/:id/duplicate',
    wrap('duplicate process', (req, res) => {
      const name = parseBody(z.object({ itemName: z.string().trim().min(1).max(64) }), req.body).itemName;
      res.status(201);
      return { process: service.duplicate(String(req.params.id), name) };
    }),
  );

  // Test tab: playground issues run by the deployed revision (test-issues.ts).
  router.get('/:id/test-issues', wrap('list test issues', async (req) => ({ issues: await listTestIssues(rt, String(req.params.id)) })));
  router.post('/:id/test-issues', wrap('create test issue', async (req, res) => {
    const out = await createTestIssue(rt, String(req.params.id), req.body);
    res.status(201);
    return out;
  }));
  router.post('/:id/test-issues/:uid/run', wrap('run test issue', (req) => rerunTestIssue(rt, String(req.params.id), String(req.params.uid))));
  // A person's choice on the workflow task the test run waits on (SCO's completeissueworkflow).
  router.post('/:id/test-issues/:uid/decide', wrap('decide workflow task', (req) => decideTestIssue(rt, String(req.params.id), String(req.params.uid), req.body)));
  router.delete('/:id/test-issues/:uid', wrap('delete test issue', (req) => deleteTestIssue(rt, String(req.params.id), String(req.params.uid))));

  router.get('/:id/plan', wrap('plan deploy', async (req) => ({ plan: await executor.plan(String(req.params.id)) })));
  router.post(
    '/:id/deploy',
    wrap('deploy process', async (req) => {
      const body = parseBody(
        z.object({ planHash: z.string().min(1), overrideDrift: z.boolean().optional(), updateDependencies: z.boolean().optional() }),
        req.body,
      );
      return executor.deploy(String(req.params.id), body.planHash, body);
    }),
  );
  // What a rename or type change (the draft's, or the proposed itemName / type) does to the KPIs and open issues using the deployed one.
  router.get(
    '/:id/dependencies',
    wrap('list dependencies', async (req) => {
      const q = parseBody(z.object({ itemName: z.string().max(64).optional(), type: z.string().max(64).optional() }), req.query);
      return {
        dependencies: await service.dependencies(String(req.params.id), {
          ...(q.itemName !== undefined ? { itemName: q.itemName } : {}),
          ...(q.type !== undefined ? { impactedObjectType: q.type } : {}),
        }),
      };
    }),
  );
  router.get('/:id/deploy-log', wrap('deploy log', (req) => ({ entries: service.repo.deployLog(String(req.params.id)) })));

  router.get(
    '/:id/runs',
    wrap('list runs', async (req) => {
      const c = service.record(String(req.params.id));
      // Runs under every name the process has had: a rename keeps its history.
      return { runs: await readRuns(service.iris.atelier, service.itemNamesOf(c), Number(req.query.limit ?? 50) || 50) };
    }),
  );
  router.get(
    '/:id/runs/:analysisId',
    wrap('read run', async (req) => {
      service.record(String(req.params.id));
      const analysisId = Number(req.params.analysisId);
      if (!Number.isInteger(analysisId) || analysisId < 1) throw new ValidationError('The analysis id must be a positive number.');
      return { live: await readAnalysisTrace(service.iris.atelier, analysisId, rt.lookup) };
    }),
  );
  // Switch the editor to a deployed version (it becomes the draft; Update deploys it).
  router.post(
    '/:id/versions/:rev/restore',
    wrap('restore version', (req) => {
      const rev = Number(req.params.rev);
      if (!Number.isInteger(rev) || rev < 1) throw new ValidationError(`"${req.params.rev}" is not a version number.`);
      const body = parseBody(z.object({ updatedAt: z.string().max(40).optional() }), req.body ?? {});
      return { process: service.restoreVersion(String(req.params.id), rev, body.updatedAt) };
    }),
  );
  router.get('/:id/revisions', wrap('list revisions', (req) => ({ revisions: service.repo.listRevisions(String(req.params.id)).map(revisionSummary) })));
  router.get(
    '/:id/revisions/:rev',
    wrap('read revision', (req) => {
      const r = service.revision(String(req.params.id), Number(req.params.rev));
      const snapshot: RevisionSnapshot = { ...revisionSummary(r), caseId: r.caseId, definition: r.definition, nodeLogic: r.logic, specJson: r.specJson, bplSource: r.bplSource };
      return { revision: snapshot };
    }),
  );
  router.get(
    '/:id/sources',
    wrap('render sources', (req) => {
      const c = service.record(String(req.params.id));
      const next = (service.repo.latestRevisionNumber(c.id) || 0) + 1;
      const g = generateProcessClass(c.definition, c.logic, next, SYSTEM_VERSION);
      return { className: processClassNames(c.id, c.definition.itemName).className, rev: next, specJson: g.specJson, bplSource: g.bplSource };
    }),
  );

  // Design time, per node
  // The parameters a node's SQL may use, with where each value comes from: the editor's parameter list and SQL autocomplete.
  router.get(
    '/:id/nodes/:nodeId/parameters',
    wrap('list node parameters', async (req) => {
      const c = service.record(String(req.params.id));
      const nodeId = nodeIdOf(req);
      if (!c.definition.nodes.some((n) => n.id === nodeId)) throw new NotFoundError(`${nodeId} is not a node of this process.`);
      return { parameters: await nodeParameters(service.iris.atelier, c.definition, c.logic, nodeId) };
    }),
  );
  router.post(
    '/:id/nodes/:nodeId/generate',
    wrap('generate node SQL', async (req) => service.generate(String(req.params.id), nodeIdOf(req), parseBody(generateBodySchema, req.body) as GenerateRequestBody)),
  );
  router.post(
    '/:id/nodes/:nodeId/preview',
    wrap('preview node', async (req) => {
      const body = parseBody(
        z.object({
          record: z.string().max(256).optional(),
          asOf: z.string().max(40).optional(),
          useDraft: z.boolean().optional(),
          // Trial SQL for the answer (one per clause): run, never stored.
          answers: z.array(z.string().trim().min(1).max(20000)).min(1).max(20).optional(),
        }),
        req.body,
      );
      return { preview: await service.preview(String(req.params.id), nodeIdOf(req), body) };
    }),
  );
  router.post(
    '/:id/nodes/:nodeId/confirm',
    wrap('confirm node', async (req) => {
      const body = parseBody(
        z.object({
          variableName: z.string().max(40).optional(),
          interpretation: z.string().max(1000).optional(),
          label: z.string().max(120).optional(),
          acceptFlags: z.array(z.string()).max(10).optional(),
          testedOn: z.object({ record: z.string().max(256).optional(), asOf: z.string().max(40).optional() }).optional(),
        }),
        req.body,
      );
      return { process: await service.confirm(String(req.params.id), nodeIdOf(req), body) };
    }),
  );
  router.patch(
    '/:id/nodes/:nodeId/logic',
    wrap('rename node variable', (req) => {
      const body = parseBody(z.object({ variableName: z.string().max(40).optional(), label: z.string().max(120).optional() }), req.body);
      return { process: service.patchLogic(String(req.params.id), nodeIdOf(req), body) };
    }),
  );
  // Edit (answers, one per clause) or reset (null) the SQL used by a decision; the result is a draft to test.
  router.put(
    '/:id/nodes/:nodeId/answers',
    wrap('set decision SQL', (req) => {
      const body = parseBody(z.object({ answers: z.array(z.string().trim().min(1).max(20000)).min(1).max(20).nullable() }), req.body);
      return { process: service.setAnswers(String(req.params.id), nodeIdOf(req), body.answers) };
    }),
  );
  // The Workbench AI's plain-words "how the answer is decided" (display only).
  router.put(
    '/:id/nodes/:nodeId/decision-summary',
    wrap('set decision summary', (req) => {
      const body = parseBody(z.object({ decisionSummary: z.string().max(2000) }), req.body);
      return { process: service.setDecisionSummary(String(req.params.id), nodeIdOf(req), body.decisionSummary) };
    }),
  );
  // Edit (sql) or reset (null) the evidence query shown with a preview's rows.
  router.put(
    '/:id/nodes/:nodeId/evidence',
    wrap('set evidence SQL', async (req) => {
      const body = parseBody(z.object({ sql: z.string().max(20000).nullable() }), req.body);
      return { process: await service.setEvidence(String(req.params.id), nodeIdOf(req), body.sql) };
    }),
  );
  router.delete('/:id/nodes/:nodeId/logic', wrap('clear node logic', (req) => ({ process: service.clearLogic(String(req.params.id), nodeIdOf(req)) })));
  router.post(
    '/:id/nodes/:nodeId/outputs',
    wrap('add named output', (req) => {
      const body = parseBody(
        z.object({
          name: z.string().regex(/^[a-z][A-Za-z0-9]{0,39}$/),
          type: z.enum(['string', 'number']).default('string'),
          orderBy: z.array(orderSchema).min(1).max(5),
          column: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/).optional(),
        }),
        req.body,
      );
      return { process: service.addOutput(String(req.params.id), nodeIdOf(req), body) };
    }),
  );

  return router;
}

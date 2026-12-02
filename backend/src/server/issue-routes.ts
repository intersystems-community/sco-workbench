// backend/src/server/issue-routes.ts
import { Router, type Request, type Response, type NextFunction } from 'express';
import type { IrisServices } from '../iris/index.js';
import { toIrisError } from '../iris/normalize-error.js';
import { isIrisError, NotFoundError, ValidationError } from '../iris/iris-error.js';
import { SCO_MAX_PAGE_SIZE } from '../iris/issue-rest-client.js';
import { queryIssueCounts } from '../iris/issues-ops.js';
import { categoryFilters, foldCounts, toIssueDetail, toIssueRow } from '../issues/issue-list.js';
import type { ProcessRuntime } from '../process/runtime.js';
import { readLiveAnalysis } from '../iris/run-trace-ops.js';
import { decideBodySchema, decideWorkflow, nativeDecide } from '../process/workflow-decide.js';
import { LIMITS } from '../process/process-definition.model.js';
import { ISSUE_TABLE } from '../process/catalog.js';
import { ValidationError as BadRequest } from '../iris/iris-error.js';

/** SCO's 400 texts for a refused close or run, in the words the page shows. */
function readableScoRefusal(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  if (/in progress|running|created|awaiting|sam/i.test(msg) && /analysis/i.test(msg)) {
    return new BadRequest('An analysis of this issue is still queued or running; wait for it to finish.');
  }
  if (/already closed/i.test(msg)) return new BadRequest('This issue is already closed.');
  if (/does not exist|not found/i.test(msg) && /process/i.test(msg)) return new BadRequest('SCO has no business process with that name.');
  return err instanceof Error ? err : new Error(msg);
}

/** The page shows one uninterrupted list, capped at SCO's own page ceiling. */
export const ISSUE_LIST_CAP = SCO_MAX_PAGE_SIZE;

/**
 * Routes for the Issue Management page. MUST be in LOCAL_API_PREFIXES
 * (iris-proxy.ts) or every route is forwarded to SCO and 404s.
 *
 * Filtering and counting are server-side: SCO's issue API is paged (1000 rows
 * maximum per request) and an instance carries tens of thousands of issues, so the
 * browser cannot hold the full set and filter locally. `/counts` answers all four
 * nav dimensions with one grouped SQL query rather than one request per badge.
 *
 * HTTP↔core translation only; the mapping lives in backend/src/issues/issue-list.ts.
 */
export function createIssueRouter(iris: IrisServices, processes?: ProcessRuntime): Router {
  const router = Router();

  // Nav badge counts. Declared before /:uid so "counts" is not read as a uid.
  router.get('/counts', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      return res.json({ counts: foldCounts(await queryIssueCounts(iris.atelier)) });
    } catch (err) {
      return next(toIrisError(err, { op: 'issue counts' }));
    }
  });

  // The issue list for one nav category. `group`/`value` are the page's own
  // vocabulary; categoryFilters rejects anything else with a 400 instead of
  // passing it to SCO, which ignores unknown filters and would return every issue.
  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const group = typeof req.query.group === 'string' ? req.query.group : '';
      const value = typeof req.query.value === 'string' ? req.query.value : '';
      const filters = categoryFilters(group, value);
      const page = await iris.issues.list({ filters, pageSize: ISSUE_LIST_CAP });
      return res.json({
        issues: page.rows.map(toIssueRow),
        totalCount: page.totalCount,
        // True when the category holds more issues than one SCO page returns; the
        // page says so rather than pretending the list is complete.
        truncated: page.totalCount > page.rows.length,
        cap: ISSUE_LIST_CAP,
      });
    } catch (err) {
      if (err instanceof ValidationError) return next(err);
      return next(toIrisError(err, { op: 'list issues' }));
    }
  });

  // Live progress of the latest analysis (design §13.2): SQL only, never SCO's
  // locking GET /scdata/v1/issues/{uid}.
  router.get('/:uid/analysis/live', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const lookup = processes?.lookup ?? (() => null);
      return res.json({ live: await readLiveAnalysis(iris.atelier, String(req.params.uid), lookup) });
    } catch (err) {
      if (err instanceof NotFoundError) return next(err);
      return next(toIrisError(err, { op: 'live analysis' }));
    }
  });

  // Run (or re-run) an analysis. POST is never retried (a retry would queue a second run).
  router.post('/:uid/analysis', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!processes) throw new BadRequest('Running analyses is not available.');
      const raw = req.body?.processName;
      if (raw !== undefined && (typeof raw !== 'string' || !raw.trim() || raw.length > LIMITS.itemName)) {
        throw new BadRequest('processName must be a production item name of at most 64 characters.');
      }
      const uid = String(req.params.uid);
      const analysis = await processes.scbi.runIssueAnalysis(uid, typeof raw === 'string' ? raw.trim() : undefined).catch((err) => {
        throw readableScoRefusal(err);
      });
      return res.status(201).json({ analysis });
    } catch (err) {
      if (err instanceof ValidationError || err instanceof NotFoundError) return next(err);
      return next(toIrisError(err, { op: 'run analysis' }));
    }
  });

  // A person's choice on the workflow task a Workbench run waits on (design 2026-11-02 §5.3).
  router.post('/:uid/analysis/decide', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!processes) throw new BadRequest('Making human decisions is not available here.');
      const body = decideBodySchema.safeParse(req.body ?? {});
      if (!body.success) throw new BadRequest('Choose one of the task’s options (option: "A", "B", …).');
      const out = await decideWorkflow(iris.atelier, nativeDecide(iris.native), processes.lookup, String(req.params.uid), body.data.option);
      return res.json(out);
    } catch (err) {
      if (isIrisError(err)) return next(err);
      return next(toIrisError(err, { op: 'decide workflow task' }));
    }
  });

  // Close an issue with a comment (design §5.3). SCO returns 200 even when the close
  // did not save (J5), so success is only reported after a re-read shows "closed".
  router.post('/:uid/close', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!processes) throw new BadRequest('Closing issues is not available.');
      const comment = typeof req.body?.comment === 'string' ? req.body.comment.trim() : '';
      if (!comment) throw new BadRequest('Write a closing comment.');
      if (comment.length > LIMITS.closeComment) {
        throw new BadRequest(`The comment can be at most ${LIMITS.closeComment} characters (it is ${comment.length}).`);
      }
      const uid = String(req.params.uid);
      await processes.scbi.closeIssue(uid, comment).catch((err) => {
        throw readableScoRefusal(err);
      });
      const [row] = await iris.atelier.query<{ status: string }>(`SELECT %EXACT(status) AS status FROM ${ISSUE_TABLE} WHERE uid = ?`, [uid]);
      if (!row) throw new NotFoundError(`No issue with uid "${uid}" was found.`);
      if (row.status !== 'closed') {
        throw new BadRequest(`SCO reported the issue closed, but it is still "${row.status}". Try again or check the issue in SCO.`);
      }
      const issue = await iris.issues.get(uid);
      return res.json({ issue: issue ? toIssueDetail(issue) : null });
    } catch (err) {
      if (err instanceof ValidationError || err instanceof NotFoundError) return next(err);
      return next(toIrisError(err, { op: 'close issue' }));
    }
  });

  // One issue, with its latest analysis when one has run.
  router.get('/:uid', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const uid = String(req.params.uid);
      const issue = await iris.issues.get(uid);
      if (!issue) return next(new NotFoundError(`No issue with uid "${uid}" was found.`));
      return res.json({ issue: toIssueDetail(issue) });
    } catch (err) {
      return next(toIrisError(err, { op: 'get issue' }));
    }
  });

  return router;
}

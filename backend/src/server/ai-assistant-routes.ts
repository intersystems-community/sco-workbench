/**
 * /api/ai-assistant — the SCO AI Assistant's readiness, read-only (design §14.5).
 * There is deliberately no credentials page and no refresh button: credentials are
 * configured in SCO by an administrator and the AI context refresh is automatic.
 *
 * NOTE: `/api/ai-assistant` must be listed in LOCAL_API_PREFIXES (iris-proxy.ts),
 * or the catch-all SCO proxy forwards it to SCO and it 404s.
 */
import { Router } from 'express';
import type { IrisServices } from '../iris/index.js';
import type { Env } from '../config/env.js';
import { toIrisError } from '../iris/normalize-error.js';
import { readAiAssistantStatus } from '../ai-assistant/ai-readiness-ops.js';

export function createAiAssistantRouter(iris: IrisServices, _env: Env): Router {
  const router = Router();

  /** GET /status → AiAssistantStatus. Partial SCO AI installs degrade to nulls, never a 500. */
  router.get('/status', async (_req, res, next) => {
    try {
      res.json(await readAiAssistantStatus({ sql: iris.atelier, native: iris.native }));
    } catch (err) {
      next(toIrisError(err, { op: 'SCO AI Assistant status' }));
    }
  });

  return router;
}

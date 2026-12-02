/**
 * Vitest setupFile for the live tiers (integration + e2e): after each test FILE, in CI
 * only, end the CSP sessions SCO is holding, so the tier never reaches the licence cap.
 *
 * Why: every test file runs in a fresh worker, so its IRIS clients open new CSP sessions
 * (the cookie jar is per process), and `/api/atelier` keeps a session for 3600s. All of
 * them share one licence bucket (same user, same IP) capped at 25 connections; past it
 * every /api/* call answers 503. The integration tier used to leave 18-19; the business
 * process suites took it over the cap, and the last files to run failed with 503 (see
 * .gitlab-ci.yml, "There is a licence reason too", and docs/integration-testing.md).
 * Ending them between files is the documented fix; a client whose session is gone just
 * gets a new one on its next request.
 *
 * CI only (GitLab sets CI=true): the instance there is ephemeral and nobody else is
 * logged in. On a shared development SCO this would also log out people's browsers.
 * Tolerant: a failure here never fails the run.
 */
import { afterAll } from 'vitest';

afterAll(async () => {
  if (process.env.CI !== 'true') return;
  try {
    const { loadEnv } = await import('../../../src/config/env.js');
    const { createIrisServices } = await import('../../../src/iris/index.js');
    const iris = createIrisServices(loadEnv());
    try {
      iris.native.callValue('%CSP.Session', '%DeleteExtent');
    } finally {
      iris.close();
    }
  } catch {
    /* hygiene only: never fail the run on it */
  }
});

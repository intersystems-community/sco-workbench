# shared/

Files that **both** workspaces (`frontend/` and `backend/`) read. Anything used by only one
workspace belongs inside that workspace.

## fixtures/

Test data read by tests on both sides. None of it ships in the app.

| File | Read by | What it guards |
|---|---|---|
| `agent-mdx-scenarios.json` | `frontend/src/app/kpi/agent-mdx-transcript.spec.ts`, `backend/test/unit/agent-mdx-transcript.test.ts`, `backend/test/agent-eval/agent-mdx-eval.eval.test.ts` | The KPI/MDX scenarios and their golden tool calls, one copy for every test |
| `humanize-lockstep.json` | `frontend/src/app/dashboard/humanize.spec.ts`, `backend/test/unit/humanize-label.test.ts` | The frontend and backend label humanizers stay identical |
| `deploy-prompt-lockstep.json` | `frontend/src/app/data-integration/deploy-prompt.spec.ts`, `backend/test/unit/deploy-prompt-lockstep.test.ts` | The frontend and backend Deploy prompts stay identical |
| `gen-deploy-prompt-lockstep.mts` | run by hand | Regenerates `deploy-prompt-lockstep.json`: `npx tsx shared/fixtures/gen-deploy-prompt-lockstep.mts` |

The two "lockstep" files exist because the same code is written once in each workspace. Each
side's test checks its copy against the same JSON, so a change to one copy without the other
fails a test.

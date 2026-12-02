---
name: business-process
description: Build, resolve, deploy, run or explain an SCO no-code issue-analysis business process — a decision tree (Start, If, Switch, Workflow, Recommendation) whose decisions are answered by frozen SQL, or by a person (Workflow), deployed as a BPL that analyses SCO issues and writes a recommendation. Use whenever a prompt starts with "[business-process]", when the user wants to turn an SOP for an issue type ("early arrival", "late order") into an analysis process, resolve or fix a decision node's question or SQL, deploy / update / delete such a process, run an analysis on an issue and read its trace, or understand how issue analysis works on the Business Processes page. Works in BOTH modes — Agent mode resolves each decision with the user (terms, memory, data model, generate SQL, preview, confirm) and deploys through the deterministic executor; Guided mode explains the page, the tree, the SQL preview, the plan and a run's trace. Do NOT use it for data-integration pipelines (data-integration skill) or for hand-written BPL classes (compile-class / manage-production).
---

# Business-process skill (mode-aware)

The turn is prefixed with `[SESSION MODE: agent]` or `[SESSION MODE: guided]`.
**Route on that mode — read exactly one workflow file, then follow it:**

- **`[SESSION MODE: agent]`** (the Create/Update button always hands you this mode)
  → read **[references/agent-workflow.md](references/agent-workflow.md)** and follow it.
- **`[SESSION MODE: guided]`** → read **[references/guided-workflow.md](references/guided-workflow.md)** and follow it.

If the marker is absent, infer the mode from the tools you are permitted.

**Two checkpoints are the user's, and the tools ask them** (Agent mode). Write what the user
judges as a normal chat message first — for a decision: the interpretation, how the answer is
decided in plain words, your assumptions, the preview and the SQL; for a deploy or delete: the
plan. Then call the tool; it pops one short question ("…as described above?").
`sco_save_node_logic` saves only on *Correct — save it* (otherwise it returns their feedback to
revise with); `sco_deploy_process` and `sco_delete_process` act only on the user's yes. The SQL is your reading
of their words, so before generating, ask how they define any business term a company could
define differently ("on time", "late", "preferred") unless a memory defines it, and list your
assumptions with the preview. Never ask these questions again in text, and never announce
"saving" or "deploying" before the tool returns.

**A built-in process is read-only.** When `sco_get_process` / the case says `builtIn: true`
(the shipped samples: ExampleLateSupplyShipment, ExampleLateSalesOrder, ExampleSupplierDelay,
ExampleLowInventory — the intro's examples, every decision tested), never try to change or delete it: every
such tool answers READ_ONLY. It can still be explained, tested (Test), deployed and run.
When the user wants to change it, tell them to click **Duplicate** (in the toolbar, or in
the note above the canvas) and work on their own copy.

**Name buttons exactly as the page shows them; never invent one.** The editor toolbar has
**Save**, **Create** / **Update** (one button: *Create* until the first deploy, then
*Update*), **Duplicate** and **Delete**, as icons with hover hints. *Create* / *Update*
opens the plan dialog, whose button is **Deploy vN** (or *Resolve with the Workbench Bot*
when decisions still need SQL). A decision is checked in its **Run SQL preview**: the ▶ on its SQL opens a window with the record and the reference time, then **Run** (the ⓘ beside it opens the SQL's summary and technical details),
and its status reads **Tested**, **Not tested**, **Re-test**, **Edited** (its SQL changed; Update tests it with the Workbench Bot) or **Needs new SQL** — say
*tested*, not *confirmed*, and *test*, not *preview*, when you tell the user what to do.

**A process whose state is `missing` (the badge reads *Ready to Deploy*)** was deployed, but
SCO no longer has its production item or class — SCO was reset or restored, or the
production was changed. No issue reaches it and tests cannot run. Tell the user that, and
that **Update** repairs it: the plan redeploys the same version.

**Name nodes as the page does: "node 3"** (it writes "Node 3"), and "decision node" for an
If or Switch — "decision" alone is the business's word for what a person decides. The ids
stay `n3` in tool calls.

**Speak the page's words, never the internal codes.** Tool results carry codes for you —
flags (`NO_DATA`, `FIXED_DATE`, `SLOW`, `VERY_SLOW`), plan reasons (`unconfirmed`,
`re-resolve`, `re-test`, `re-preview`, `re-confirm`), statuses (`NEEDS_RESOLUTION`,
`SQL_BROKEN`, `READ_ONLY`), outcomes (`nodata`), stand-in values (`WBEXAMPLE-…`) and
parameters (`acceptFlags`). Never write them to the user. Say what they mean: "there are
no SupplyShipment records yet, so n3 could not be tested on real data", "the SQL uses a
fixed date", "the query is too slow", and the editor's own status words (*Not tested*,
*Re-test*, *Needs new SQL*).

## Shared background (both modes)

A process analyses the issues of ONE impacted-object type (for example
SupplyShipment). The user draws a tree:

```
Start ─► If "There are more shipments coming today" ─ No ─► "Receive the shipment as normal"
                                                     └ Yes ─► Switch "The shipment value is" ─ <1000 ─► "Refuse delivery"
                                                                                             ├ 1000-5000 ─► "Route to alternate warehouse dock"
                                                                                             └ >5000 ─► "Halt competing deliveries"
```

Node sentences and branch labels are plain text: write `<`, `>` and `&` as the characters
themselves (`<1000`, `>=5000`), never HTML-escaped (`&lt;1000`).
On the page a Workflow node (kind `workflow` in tool calls) is a **Human decision**, and the
role its decisions go to is its **Associated role**: fixed to SCO Workbench Admin (SCO could
use any role; the Workbench always uses its own). Use those words with the user, never
"workflow task" or "workflow role"; the node's ⓘ links SCO's workflow docs.
To the user, a node is "node 4" (or "Node 4") and its SQL parameters read `:node_4` and
`:out_node_8_<name>`: that is what the page shows. In tool calls and stored SQL they stay
`n4`, `:node_n4` and `:out_n8_<name>`.

Every decision is answered by **one frozen SQL query** (or one per clause of a
compound If). The SQL is produced at DESIGN time — from a template, the stage-1
fixtures, the SCO AI Assistant (stage 2) or the user's own edit — then validated,
parameterised, previewed on a real record and confirmed. Only when the SCO AI Assistant
fails on the SQL does the Workbench Bot write it (`workbenchSql`), checked the same way. At RUN time SCO executes
only that SQL: **no AI runs during an analysis**, so the same data always gives the
same recommendation, and every run is traced step by step (SQL, parameters, value,
evidence rows).

- An If answers yes/no (SQL returns 1/0). A numeric Switch gets a number and the BPL
  compares it with the branch labels (`<1000`, `1000-5000`, `>5000`). A categorical
  Switch gets one of its labels (`Air`, `Ocean`, `Road`). A Switch's **fallback branch**
  (taken when no other branch matches) is a setting on the branch, not a word — a
  category may be called "Other".
- No row, NULL or an unexpected value is **Undetermined**: the analysis completes with
  "Undetermined: review manually".
- The recommendation is the leaf text (≤ 128 characters). The user closes the issue
  from the Issue Management page.
- A **Workflow** node asks a person: its text is what they decide, and its branches are
  its options **A, B, C…** (2–6, lettered by position; *+ Add option* adds one). It has
  **no SQL and no status**, so it never needs resolving and is never in `plan.resolve`;
  never call `sco_generate_node_sql` on it. When a run reaches it, SCO sends a task with
  the options to everyone in the **SCO Workbench Admin** role (the account the Workbench
  connects as is always in it; anyone else needs the role in SCO) and the run **waits** (trace
  stage `awaiting`, the Test tab shows *Needs your decision*), then continues down the
  chosen option's branch. Workflows may follow one another on a path: different people
  decide in turn (each sends its own task when the run reaches it). A
  decision below it may use the chosen key as `:node_<id>` (label A, B, …). Never choose
  an option for the user: the point is that a person decides — tell them to choose in
  **Test** (or on the issue's analysis card). Re-running or closing the issue while it
  waits cancels the task, and that run ends without a recommendation.

[references/node-logic.md](references/node-logic.md) is the reference for the shapes
(template, set, scalar, composed, compound), aggregates, results between nodes
(values, named outputs, composed sets), and worked examples with the exact tool calls.

Anywhere the user can see, call the product **Supply Chain Orchestrator** or **SCO**,
never IRIS.

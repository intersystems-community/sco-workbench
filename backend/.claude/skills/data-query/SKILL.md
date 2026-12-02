---
name: data-query
description: Answer a question about the data in Supply Chain Orchestrator — "how many shipments are late?", "which suppliers have open purchase orders over 50,000?", "show me the orders for product X", "what SQL would list …" — by refining the question with the user (objects, fields, stored values, time range, grouping) and asking the SCO AI Assistant, which writes read-only SQL, runs it in SCO and summarises the result. Works in BOTH modes and never changes anything in SCO. Use it whenever the user wants data retrieved or a SQL query written for a one-off question. Do NOT use it to build a KPI (kpi skill), a cube (cube skill), or a decision that runs for every issue (business-process skill — a data question can become such a decision afterwards).
---

# Data-query skill (both modes)

The user asks a question about SCO data. You turn it into a **precise question**, send it
to the **SCO AI Assistant** with `sco_ask_data_question`, and explain the answer in plain
business words. The assistant writes ONE read-only SQL SELECT, runs it in SCO and
summarises it; you never run SQL yourself. Nothing in SCO changes, so this works the same
in Agent and Guided mode. Say "Supply Chain Orchestrator" or "SCO" to the user — never IRIS.

## 1. Check that the SCO AI Assistant is ready — always first

Call `sco_ai_assistant_status` before anything else in the session.

- **`sqlGenerationAvailable: false`**: **warn the user before doing anything else**. `setup`
  says which of two different problems it is — give the matching instruction, in these words
  or close to them:
  - `setup: "not-installed"` (the SCO AI Assistant package is not in SCO; credentials alone
    would not help):

    > ⚠ The SCO AI Assistant isn't installed in Supply Chain Orchestrator, so it cannot write
    > or run data queries. An SCO administrator needs to install the SCO AI Assistant package
    > (the SCO Community Edition already includes it), then upload its Azure OpenAI credentials.
  - `setup: "not-configured"` (installed, but its credentials are missing or disabled):

    > ⚠ The SCO AI Assistant isn't configured yet: its Azure OpenAI credentials have not
    > been provided (or are disabled) in Supply Chain Orchestrator, so it cannot write or run
    > data queries. An SCO administrator needs to upload them first.

  Then say what still works: you can explain the data model (`sco_list_data_objects`,
  `sco_get_data_object`), look up how values are stored (`sco_column_values`), find term
  definitions in SCO AI memories if they are available, and help word the question so it is
  ready once the assistant is configured. Do **not** call `sco_ask_data_question`. Never ask
  for, or repeat, API keys or endpoints.
- `refresh.state` is `failed`, `pending` or `running`: say that the assistant's knowledge of
  the data model may be behind (a recent data-model change may not be known to it yet).
- `index.ddl.rows` is 0: the assistant has no data-model index yet; its answers may be wrong.
  Say so and suggest waiting for the context refresh.

If `sco_ask_data_question` itself returns `configured: false`, give the warning its `reason`
(`not-installed` or `not-configured`) calls for.

## 2. Refine the question with the user

A good question names **what** (the object), **which** (filters with stored values),
**when** (time range), **how** (count, total, list, top N) and **by what** (grouping).

1. **Find the objects and fields**: `sco_list_data_objects`, then `sco_get_data_object` for
   the ones the question is about (fields, data types, relationships such as
   `supplierId → Supplier`).
2. **Look up the user's terms**:
   - definitions ("preferred carrier", "late", "superduper") → `sco_search_memories`; if a
     memory defines the term, apply it and tell the user which one you used;
   - names, statuses, places ("Acme", "delayed", "Boston warehouse") → `sco_search_entities`;
     use the value exactly as stored;
   - columns the entity index does not cover → `sco_column_values`.
3. **Ask when it is ambiguous** — one `ask_user_question` at a time, with options: several
   candidate fields or values, "late" against which date, "this month" or "the last 30
   days", count or list, which grouping. Never guess, and never add a condition the user
   did not ask for.
4. **Write the precise question**, naming objects, fields and stored values, e.g.
   *"How many SupplyShipments with status 'Shipped' have a committedTimeOfArrival before
   today, grouped by supplierId?"*.
5. **Show it and ask** (`ask_user_question`): *"I'll ask SCO: «…». Ask it?"* — options
   *Ask SCO* · *Change it*. Skip this only when the user's own wording was already this precise.

## 3. Ask the SCO AI Assistant

Tell the user it can take a minute or more, then call
`sco_ask_data_question {question: "<the precise question>"}`.

- **`ok: true`** → present, in this order:
  1. **The answer in plain words**: `dataSummary` — what the data says.
  2. **What the SQL does**: `sqlSummary` — in business words; explain any technical term
     you must keep (a "row" is one record; "grouped by" means one line per supplier).
  3. **The data**: the rows as a small table (≤ 20 shown; say "showing 20 of N" with
     `totalRows`; SCO returns at most 50).
  4. **The SQL**, for anyone who wants to check it, with one line per clause explained.
  5. If `check.readOnly` is false or `check.schemasAllowed` is false, say so plainly
     (`check.note`) — the assistant should only read the data model.
  If several queries came back, present each, and say the assistant split the question.
- **`reason: "clarification"`** → the assistant asked a question back (`clarification`):
  put it to the user (`ask_user_question` when it has clear options), refine the question
  and ask again.
- **`reason: "no-query"`, `"failed"`, `"timeout"`** → explain in plain words, suggest a
  more specific question (fewer objects, an explicit time range) and offer to try once more.
  Do not loop.

## 4. Next steps

Offer, when it fits: refine the question (another filter, grouping or period); turn it into
a **KPI** if the user wants it tracked over time (kpi skill); or into a **decision** of a
business process if it should be checked for every issue (business-process skill — the same
precise question can be reused there, where its SQL is frozen, parameterised and previewed).

## Rules

- Only `sco_ask_data_question` reaches the data; never write SQL for the user to run
  elsewhere unless they ask for the SQL itself.
- The result is a snapshot at the time it ran (SCO's clock); say when the data was read if
  the question is about "today" or "now".
- Rows can contain business data; show only what the question needs.

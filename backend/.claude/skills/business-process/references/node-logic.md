# Node logic: shapes, answers, results between nodes, worked examples

Design reference: docs/design/2026-10-07-no-code-business-process-design.md §8–§10.

## Answer types (from the node and its branches — not your choice)

| Node | answerType | The SQL returns | The node's value |
|---|---|---|---|
| If | boolean | one row, one column `answer`: 1 or 0 | "yes" / "no" |
| Switch with numeric branches | number | one numeric `answer` | the number; the BPL compares it with the labels |
| Switch with category branches | label | one text `answer` | the matching branch label (case-insensitive) |
| any | — | no row, NULL, a value that does not fit | "" → **Undetermined** |

The answer is read from the one column, whatever it is called: a query whose single column
has another alias (`SUM(q) AS total`) or none is accepted and stored as `AS answer`. Never
regenerate or hand-write SQL just to fix the alias. Two columns, or `*`, are refused.

## Shapes (`sco_generate_node_sql.shape`) — the AI writes as little SQL as possible

| Shape | Use for | You give | The backend derives |
|---|---|---|---|
| `template` | a **Switch** whose value is exactly ONE field of the impacted record ("the shipping cost is" → `<1000`, `1000-5000`, …) | `field` | the whole query, no AI |

**Never `template` for an If.** A field is a value (350), not yes or no, so every run would be
Undetermined; the backend refuses it (`template-yes-no`). "If the product stock is less than
400" is `scalar` with the comparison in the question ("Is this ProductInventory's quantity less
than 400?"), or a Switch on the field with branches `<400` / `>=400`.
| `set` (default for yes/no and count-like questions) | "are there other shipments due today?", "late more than twice?", "total stock" | `columns` the rows need, `aggregate`, `orderBy` | answer, evidence (first 10 rows), named outputs — from the same row set |
| `scalar` | a computed value about one record ("is its carrier preferred?", "how many days early?", "which of Air/Ocean/Road") | — | evidence (an inputs view) when it can |
| `composed` | "any / all / none / at least n of **those** records" | `over` (the ancestor set node), `quantifier`, `conditionColumn` | the answer: the ancestor's frozen row set + a per-record condition |
| `compound` (If only) | "A and B", "A or B", "A unless B" | `clauses[]` (each with its own shape) and `combine` | runs clauses in order with short-circuit |

### Aggregates for `set`

| Sentence | `aggregate` | Empty set |
|---|---|---|
| "if there are any …" | `{ "fn": "exists" }` | 0 → No |
| "more than twice" | `{ "fn": "count", "op": ">", "value": 2 }` | 0 → No |
| "at least 3" | `{ "fn": "count", "op": ">=", "value": 3 }` | 0 |
| "how many …" (number switch) | `{ "fn": "count" }` | 0 |
| "the total quantity" | `{ "fn": "sum", "column": "quantity", "emptyAs": 0 }` | 0 or Undetermined — decide from the sentence and say which |
| "the earliest / latest / average" | `{ "fn": "min" \| "max" \| "avg", "column": "…" }` | Undetermined unless `emptyAs: 0` |

The threshold comes from the sentence ("more than twice" → 2) and stays a constant.
Every `orderBy` gets the key appended, so ties break the same way on every run.

### Quantifiers for `composed`

`"any"`, `"all"`, `"none"`, or `{ "count": { "op": ">=", "value": 2 } }`. ALL and NONE over
an empty set are **Undetermined**, not silently true — suggest an earlier branch on the
ancestor's own Yes/No when that matters.

## Results between nodes (§9.5) — only from ANCESTORS

| The later node needs | Mechanism | How |
|---|---|---|
| a **value** computed earlier ("twice the shipment value", "that many days") | bound parameter | put the ancestor in `refersTo`; the backend writes its preview value into the request and turns it into `:node_<id>` |
| **one record** found earlier ("that shipment") | named output | ask which record of the set ("the earliest-arriving"); `sco_add_named_output {caseId, nodeId:<ancestor>, name:"earliestOtherShipmentUid", orderBy:[{column:"estimatedTimeOfArrival",dir:"asc"}]}`; then generate the later node with `refersTo:[ancestor]` |
| a **set** found earlier ("those shipments") | composed | `shape:"composed", over:<ancestor>` with the per-record question about ONE record |

A sibling branch's result never exists on this path. A yes/no value cannot be a SQL
parameter (use the branch instead).

A **Workflow** ancestor's value is the key the person chose (`A`, `B`, …; a label). It has
no SQL and no outputs. Usually its own branches are enough; when a later decision really
needs the choice as a value, put the Workflow in `refersTo` and use `:node_<id>`. In a
Test preview the Workflow's value is the option whose branch leads to the decision.

## Worked examples (process bound to SupplyShipment)

**E1 · "If there are more shipments coming today"** (If, set + EXISTS)
```json
{ "question": "Besides this shipment, which inbound SupplyShipments are due to arrive today and have not arrived yet?",
  "shape": "set", "columns": ["estimatedTimeOfArrival", "supplierId", "carrierId"],
  "aggregate": { "fn": "exists" }, "orderBy": [{ "column": "estimatedTimeOfArrival", "dir": "asc" }],
  "variableName": "moreShipmentsToday", "label": "More shipments coming today?" }
```

**E2 · "If the supplier has been late more than twice this month"** (If, set + COUNT > 2) —
first confirm what "late" means (actual arrival after committed arrival).
```json
{ "question": "Which SupplyShipments from this shipment's supplier arrived after their committedTimeOfArrival during the current calendar month?",
  "shape": "set", "columns": ["committedTimeOfArrival", "actualTimeOfArrival"],
  "aggregate": { "fn": "count", "op": ">", "value": 2 }, "orderBy": [{ "column": "actualTimeOfArrival", "dir": "asc" }],
  "variableName": "supplierOftenLate" }
```

**E3 · "The stock already at the destination warehouse is"** (numeric Switch, set + SUM)
```json
{ "question": "Which ProductInventory records at this shipment's destinationLocationId are for the products on this shipment's SupplyShipmentLines?",
  "shape": "set", "columns": ["productId", "quantity"], "aggregate": { "fn": "sum", "column": "quantity", "emptyAs": 0 },
  "orderBy": [{ "column": "quantity", "dir": "desc" }], "variableName": "stockAtDestination" }
```

**E4 · "If the shipment is more than 2 days early"** (If, scalar)
`{ "question": "Is this shipment's estimatedTimeOfArrival more than 2 days before its committedTimeOfArrival?", "shape": "scalar", "variableName": "arrivesEarly" }`

**E5 · "How the shipment travels"** (Switch Air / Ocean / Road, scalar label) — list the values
in use with `sco_column_values {table:"SC_Data.SupplyShipment", column:"transportMode"}`,
ask how unmapped ones (RAIL) map, and write the mapping into the question:
`{ "question": "Which of 'Air', 'Ocean' or 'Road' describes this shipment's transportMode? (AIR → Air; SEA → Ocean; TRUCK or RAIL → Road.)", "shape": "scalar", "variableName": "transportMode" }`
A new mode later returns NULL → Undetermined, never a wrong branch.

**E6 · "The shipping cost is"** (numeric Switch, template)
`{ "question": "What is this shipment's shippingCost?", "shape": "template", "field": "shippingCost", "variableName": "shippingCost" }`
SCO has no "shipment value" field: if the user says "value", ask whether they mean
`shippingCost` or something like "the total value of its lines".

**E7 · "If that shipment's carrier is a preferred carrier"** (under E1's Yes)
1. Ask which of E1's shipments "that shipment" is → the earliest-arriving.
2. `sco_add_named_output { nodeId: "n2", name: "earliestOtherShipmentUid", orderBy: [{ "column": "estimatedTimeOfArrival", "dir": "asc" }] }`
3. "Preferred carrier" from memory: *"Preferred carriers are carriers whose type is 'Contract'."*
```json
{ "question": "Is the carrier of the SupplyShipment identified by earliestOtherShipmentUid (from step n2) a preferred carrier? (SCO memory: \"Preferred carriers are carriers whose type is 'Contract'.\")",
  "shape": "scalar", "refersTo": ["n2"], "variableName": "carrierPreferred",
  "memoryRefs": [{ "uid": "<memory uid>", "docSha": "<sha>", "excerpt": "Preferred carriers are carriers whose type is 'Contract'." }] }
```

**E8 · "If any of those shipments comes from the same supplier as this one"** (composed ANY over n2)
`{ "question": "Is this record of step n2's set from the same supplier as this shipment?", "shape": "composed", "over": "n2", "quantifier": "any", "conditionColumn": "sameSupplier", "variableName": "sameSupplierShipment" }`

**E9 · "If at least two of those shipments are going to the same warehouse"** — as E8 with
`"quantifier": { "count": { "op": ">=", "value": 2 } }` and "same destinationLocationId".

**E10 · "If another shipment from the same supplier is due within that many days"**, where
"that many days" is n15's number:
`{ "question": "Which other SupplyShipments from this shipment's supplier, besides this one, are due within the next N days and have not arrived yet? (N = the number of days early, from step n15)", "shape": "set", "columns": ["estimatedTimeOfArrival"], "aggregate": { "fn": "exists" }, "refersTo": ["n15"] }`

**E11 · "If the supplier has been late more than twice this month and the shipping cost is over 1000"** (compound ALL)
```json
{ "question": "Late more than twice this month AND shipping cost over 1000", "shape": "compound", "combine": "ALL",
  "clauses": [
    { "text": "The supplier was late more than twice this month", "question": "<E2's question>", "shape": "set",
      "columns": ["committedTimeOfArrival", "actualTimeOfArrival"], "aggregate": { "fn": "count", "op": ">", "value": 2 } },
    { "text": "The shipping cost is over 1000", "question": "Is this shipment's shipping cost over 1000?", "shape": "scalar" }
  ], "variableName": "lateAndCostly" }
```
Suggest splitting a compound If into separate nodes only when the clauses lead to
different recommendations.

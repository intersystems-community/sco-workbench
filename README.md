# SCO Workbench

**InterSystems Supply Chain Orchestrator (SCO)** is a supply chain decision intelligence platform
built on the **InterSystems IRIS** data platform. It unifies data across your entire supply chain
ecosystem, delivers end-to-end visibility, performs intelligent analysis, orchestrates business
processes, and assists decision making through data, analytics, and AI. SCO enables supply chain
teams to move from reactive firefighting to proactive, data-driven decision making.

**SCO Workbench** is a UI application to help users new to SCO, with limited or no prior knowledge of InterSystems technologies, to quickly get started and explore SCO features. It allows application builders to perform common SCO tasks
needed for your supply chain application, such as defining your data model, connecting data sources,
building KPIs and analytics cubes, identifying supply chain risks based on data and client specific
logic, analysing issues with business processes built from your SOPs, and visualize data and
components built in a dashboard — with an optional **Workbench Bot** that walks you through each
form. Note that not all SCO features are exposed through SCO Workbench — refer to the product
documentation for the full capabilities of SCO.

**Watch the demo video** — click the image below to play it on YouTube.

[![SCO Workbench demo video — click to play on YouTube](https://img.youtube.com/vi/QTavVUnaVh8/maxresdefault.jpg)](https://www.youtube.com/watch?v=QTavVUnaVh8)

> [!WARNING]
> **Do not connect SCO Workbench to a production SCO instance.**
> SCO Workbench generates and deploys code, populates data, and makes other changes to
> the SCO instance it is connected to. Use a **dedicated development or test instance** only.
> If you don't have one, the free [**SCO Community Edition**](https://github.com/intersystems-community/sco-community-setup-example) is a good starting point.

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Workbench Bot](#workbench-bot)
- [Troubleshooting](#troubleshooting)
- [Learn more](#learn-more)
- [Contributing](#contributing)

## Features

| Page | What you can do |
|---|---|
| **Introduction** | A tour of SCO and the Workbench — what each capability is for, with links to the product documentation. |
| **Load sample data** | Load a ready-made supply chain data set (customers, suppliers, products, orders…) into your instance, so there is real data to build on. Optional — skip it if your instance already holds your own data. |
| **Data Model** | Browse the SCO data model and add your own **custom objects and attributes**. |
| **Data Integration** | Build an ingestion pipeline in a wizard: pick a source (**local file, SFTP/FTP, SQL database, or Amazon S3**), test the connection, map its fields onto an SCO class, then deploy it to your instance. |
| **Analytics Cube** | See every cube in the instance and inspect its structure (measures, dimension → hierarchy → level tree). Create, edit, delete and **build (populate)** your own cubes — measures with aggregates, plus data and multi-level time dimensions. SCO's built-in cubes are shown read-only. |
| **Business KPI** | Full create / read / update / delete for Business KPI definitions: cube, measure, value type, thresholds, issues, MDX conditions and dimensions. |
| **Dashboard** | Assemble tiles and charts over your cubes and KPIs, arrange them by dragging and resizing, and keep the layout. |
| **Issue Management** | Review the issues your KPIs have identified, with their severity and impact, and the analysis a business process ran on each. |
| **Business Process** | Turn an SOP for an issue type into a no-code **decision tree** (If, Switch and Recommendation nodes) on a canvas. Each decision is answered by SQL the SCO AI Assistant writes and you test on a real record. Deploy it, try it on test issues, and follow every run step by step. Four ready-made examples are included. An SOP is the simplest form of business process; SCO supports much more — see [Beyond the SOP](#business-processes-beyond-the-sop). |
| **Others** | Overviews of SCO capabilities that are not managed in the Workbench — scenario analysis, ML forecasting, the SCO AI Assistant for business users, Track & Trace — each linking to the official documentation. |
| **Workbench Bot** | An optional chat panel docked on the right that teaches the Workbench and fills in its forms for you. See [Workbench Bot](#workbench-bot). |

### Business processes: beyond the SOP

The Workbench builds the simplest kind of business process: an SOP written as a decision tree,
where each question is answered by a SQL query against your SCO data and each branch ends in a
recommendation. Closing the issue records that the recommendation was accepted. It is a quick way to
start, and most teams already have their SOPs written down.

SCO business processes can do much more. A developer builds these in SCO, outside the Workbench:

| What else a business process can do | Example, for a late manufacturing order |
|---|---|
| **Get data in other ways** — call other systems through business operations (REST or SOAP APIs, files, FTP, other databases), not only SQL on SCO data | Ask the ERP for the order's latest status, or read a file the supplier sends |
| **Use more kinds of logic** — business rules, data transformations, custom code, and workflow tasks that hand work to a person | Route the order to the supervisor of that line for review |
| **Compare options with SCO scenario analysis** — weigh several resolution options on the current data, each with its cost impact, time impact and feasibility, and mark one as recommended | Compare adding workers, running overtime, or moving the order to another line |
| **Carry out the chosen option** — start actions in SCO and in other systems. When they succeed, the issue closes; if one fails, the issue is flagged for follow-up | Email the supervisor, create a report of late orders, or — if the shift plan is kept in SCO — add the extra workers to the next run |

To learn more, see
[Business Processes and Business Logic](https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls?KEY=EGIN_busproc),
[Using BPL for Issue Analysis](https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls?KEY=SCINTRO_bpl) and
[Adding and Selecting Workflow Scenarios](https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls?KEY=SCINTRO_workflowscen).

## How it works

- **One container.** The frontend, the backend API and the connection to your instance ship in a
  single Docker image. You point it at your SCO instance and open a browser.
- **It works through SCO's own APIs.** The artifacts you create are written into your
  instance the same way you would write them yourself: cube, pipeline and business process classes
  are compiled into your namespace, KPI definitions go through the SCO KPI API, and interoperability
  hosts and business processes are added to your production. Everything it creates is an ordinary
  SCO artifact you can inspect, change or remove from the Management Portal, with or without the
  Workbench.
- **Your credentials stay on the server.** The browser talks only to the Workbench backend, which
  adds the SCO credentials from your `.env` server-side. They are never sent to the browser.

## Requirements

- **Docker** with Compose (Docker Desktop, or Docker Engine plus the `docker compose` plugin).
- **A running SCO instance** the Workbench can reach: its web port (`52773`) and superserver port
  (`1972`) reachable from the machine running Docker, and the name of the namespace you created.
- **A SCO user account on that instance** for the Workbench to act as. Grant it superuser privileges to
  unlock every Workbench capability.
- **Optional: access to one Claude provider** for the Workbench Bot. Without it the Workbench starts
  normally and every non-AI feature works; only the AI-driven actions stand down, and each one says
  so.
- **Optional: the SCO AI Assistant**, an add-on package for SCO, and your own Azure OpenAI
  credentials for it. Install the package as described in
  [Setting up the SCO AI Assistant](https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls?KEY=SCASST_setup) — the
  [SCO Community Edition](https://github.com/intersystems-community/sco-community-setup-example)
  already includes it — then add your credentials to SCO as described in
  [Setting up credentials](https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls?KEY=SCAPI_assistant#SCAPI_assistant_credentials).
  A business process needs it to write the SQL of new decisions; the built-in examples and
  already-tested decisions deploy without it. See [Workbench Bot and SCO AI Assistant](#workbench-bot-and-sco-ai-assistant).

## Quick start

```bash
cp .env.example .env      # then edit .env: your SCO host, namespace and credentials
docker compose up -d --build
```

Open **<http://localhost:3000>**.

Start on **Load sample data** if your instance is empty, then work down the Features list. If you
configured a Claude provider, open the **Workbench Bot** with the button at the bottom-right.

To stop it, `docker compose down`. Your sessions and saved integration cases live in a Docker volume
(`workbench-data`), so they survive a restart; `docker compose down -v` deletes them.

## Configuration

All settings are read from `.env` at startup — see **[.env.example](.env.example)** for the
annotated list. `.env` is gitignored; never commit it.

The essentials:

| Variable | Purpose |
|---|---|
| `SCO_HOST` | Where your SCO instance runs. Keep `host.docker.internal` when it runs on the same machine as the Workbench container (including as its own container with published ports); otherwise its hostname or IP. |
| `SCO_WEB_PORT`, `SCO_SUPERSERVER_PORT` | The instance's web and superserver ports (`52773` / `1972` by default). |
| `SCO_NAMESPACE` | **Required** — the name of the namespace you created for SCO. There is no default; the example uses `SC`. |
| `SCO_USER`, `SCO_PASSWORD` | The account the Workbench uses for every call to your instance. |
| `CLAUDE_PROVIDER`, `ANTHROPIC_MODEL` + provider credentials | Only for the Workbench Bot. Pick one provider; leave the whole block unset to run without AI. |

Everything else has a working default.

## Workbench Bot

The Workbench Bot is an optional chat panel built on the **Claude Agent SDK**. Read this section
before using it — it explains what it can change in your environment and what data leaves it.

### Workbench Bot and SCO AI Assistant

They are two different assistants. The Workbench uses the SCO AI Assistant for one job: writing
the SQL behind business process decisions.

| | Workbench Bot | SCO AI Assistant |
|---|---|---|
| What it is | The Workbench's chat panel: explains the pages, fills in forms, works through tasks with you | An add-on package for SCO (built in to the SCO Community Edition): answers questions about your data and writes SQL |
| Model | Claude, through the provider you choose | Azure OpenAI |
| Set up in | The Workbench's `.env` ([Choosing a Claude provider](#choosing-a-claude-provider)) | SCO: [install the package](https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls?KEY=SCASST_setup) (the Community Edition includes it), then [add your own Azure OpenAI credentials](https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls?KEY=SCAPI_assistant#SCAPI_assistant_credentials) |
| Without it | No chat; everything else works | New business process decisions get no SQL; everything else works |

**Resolve with the Workbench Bot** in a business process's deploy plan uses both: the Workbench Bot
works through each decision with you, and the SCO AI Assistant writes its SQL.

### What it does

It works in **Guided** mode: it explains the Workbench, answers questions about what already exists
in your instance, and fills in the forms for you while **you** click the final Save, Build or Deploy.
It can guide these tasks end to end:

1. **Build an analytics cube** over one of your data model classes.
2. **Create or update a Business KPI**.
3. **Create a data pipeline** that ingests external data (file, SFTP/FTP, SQL, S3) into an SCO class.
4. **Deploy an interoperability host** onto your running production.
5. **Answer questions about the instance** — which classes, cubes and KPIs exist and how they are
   shaped — by reading your instance rather than guessing.
6. **Build a business process** — draw the decision tree on the canvas from your SOP. When you click
   **Resolve with the Workbench Bot** in the deploy plan, it works through each decision with you, asks
   the SCO AI Assistant to write its SQL, and previews and tests that SQL on a record before you
   deploy.


| Action | Effect on your instance | Reversible? |
|---|---|---|
| Import + compile a class | Writes and compiles ObjectScript source in the namespace. **Overwrites an existing class of the same name**, with no backup of the old source. | Only by restoring the previous source yourself. Treat a name collision as destructive. |
| Build (populate) a cube | Creates or replaces the cube's fact and index tables. Uses CPU and I/O on the SCO server; can run long over a large source table. | Yes — rebuild, or drop the cube's data. |
| Create / update a Business KPI | Writes the definition through the SCO KPI API. An update **overwrites** the previous one; there is no version history. | Update: only by re-entering the old values. |
| Delete a Business KPI | Removes the definition. | **No.** Permanent. |
| Add a host to the production | Adds a config item to the **running** production, **disabled** by default — so configuring a host never starts a workflow on its own. | Yes — remove the item from the Management Portal. |
| **Enable** a host | **Starts the workflow**: it begins reading and moving files, polling SFTP/FTP, querying your source database, fetching from S3, and writing records into SCO. | The host can be disabled again, but **data already ingested and files already moved stay that way.** |
| Deploy a business process | Compiles its class and adds it, **enabled**, to the running production: from then on it analyses the issues it is set for and writes a recommendation on each. An update replaces the deployed version (earlier versions are kept and can be restored). | Yes — delete it from the Business Process page. **Recommendations already written stay.** |

Deploying a pipeline also copies the files you uploaded into your SCO container.

### What leaves your environment

When the **Workbench Bot** runs, your Claude provider receives: your chat messages; a compact
description of the page you are on and the values in its form; the system prompt and skill
instructions (which include your namespace and port numbers); and the **metadata** the read-only
tools return — class, property, cube, dimension, measure and KPI **names** and types, row **counts**,
production status — plus any ObjectScript generated during the turn.

When a business process decision's SQL is written, the **SCO AI Assistant** sends the decision's
question and your data model to the Azure OpenAI deployment set up in SCO, under its own
configuration rather than the Workbench's.

What each provider does with that (retention, training, region) is governed by **your** contract
with it — your Claude provider, and Azure OpenAI for the SCO AI Assistant — not by the Workbench. Sessions and the audit trail are stored locally in the
container's volume.

### Choosing a Claude provider

Pick **one** of five deployment options with `CLAUDE_PROVIDER` and set its credentials in `.env`:

| `CLAUDE_PROVIDER` | Provider | Where inference runs |
|---|---|---|
| `bedrock` | Amazon Bedrock | Your AWS account |
| `anthropic` | Anthropic Claude API | Anthropic |
| `claude-aws` | Claude Platform on AWS | Anthropic, billed through AWS Marketplace |
| `vertex` | Google Cloud's Agent Platform (Vertex AI) | Your GCP project |
| `foundry` | Microsoft Foundry (Azure) | Your Azure resource |

`ANTHROPIC_MODEL` is required for every provider and its form differs — a Bedrock inference-profile
id, a plain Claude model id, a Vertex model id, or, on Foundry, **the Azure deployment name you
chose**. [.env.example](.env.example) has a block per provider with the exact variables.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Pages show connection errors; logs mention `ECONNREFUSED` to your instance | The container cannot reach your instance. Keep `SCO_HOST=host.docker.internal` when SCO runs on the same machine, and confirm ports `52773` and `1972` are published there. |
| `401`/`403` from your instance | Check `SCO_USER` / `SCO_PASSWORD`, and that the account has rights in `SCO_NAMESPACE`. |
| Pages are empty and cubes/classes are missing | `SCO_NAMESPACE` does not match the namespace you created for SCO. |
| The Workbench Bot's composer says *"Claude key not provided"* | No Claude provider is configured — see [Choosing a Claude provider](#choosing-a-claude-provider). Everything else keeps working. |
| A Workbench Bot action reports *"Invalid credentials provided for Claude…"* | A provider is configured but your credentials were rejected. A bad credential can only be detected on use, so it surfaces here rather than at startup. |
| A business process's deploy plan says *"The SCO AI Assistant is not installed in SCO"* and **Resolve with the Workbench Bot** is disabled | SCO does not have the SCO AI Assistant package. [Install it](https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls?KEY=SCASST_setup), add your own [Azure OpenAI credentials](https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls?KEY=SCAPI_assistant#SCAPI_assistant_credentials), then open the plan again. |
| A business process's deploy plan says *"The SCO AI Assistant is not configured"* and **Resolve with the Workbench Bot** is disabled | The package is installed but has no credentials: add your own [Azure OpenAI credentials](https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls?KEY=SCAPI_assistant#SCAPI_assistant_credentials) to SCO, then open the plan again. |
| Port 3000 is already in use | Change the published port in [docker-compose.yml](docker-compose.yml) (e.g. `"8080:3000"`). |
| `docker compose up` fails to start after an upgrade | Rebuild rather than reusing the old image: `docker compose up -d --build`. |

## Learn more

- [Supply Chain Orchestrator documentation](https://docs.intersystems.com/supplychain20261/csp/docbook/DocBook.UI.Page.cls)
- [InterSystems IRIS documentation](https://docs.intersystems.com/irislatest/csp/docbook/DocBook.UI.Page.cls)
- [Claude Code third-party integrations](https://code.claude.com/docs/en/third-party-integrations) —
  the provider matrix behind the Workbench Bot

## Contributing

Running the app from source is documented separately:

- [docs/development.md](docs/development.md) — dev environment setup, running in watch mode, the
  test tiers.

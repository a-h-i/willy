# Pipeline

How companies come into willy, what pipelines collect about them and how they are judged. Words are defined in the [glossary](../GLOSSARY.md).

A **pipeline** is a graph of nodes that people build and edit in the dashboard ([the editor](dashboard.md#the-pipeline-editor)); saving makes a new **version**. A **run** takes one version over one company (or over none, for a pipeline that finds companies) and keeps that version to its end. Each node is a trigger, a step a worker runs (a tool, a source, a model, a fit), or a node the API runs itself (a branch, a rule, a rank, readiness, an intake, a manual add, leader contacts, a broadcast, an output), or an approval that waits for a person. What a step returns is a **finding**: a kind, a value and the page it came from. Findings are stored as **evidence**, never merged in place, and a company's **current view** is the latest unflagged finding of each kind. A **capability** is what a worker offers: a tool or a model connector. Workers are a generic harness; willy's tools and the [HTTP tools](#http-tools) defined in the app are what they offer.

A company comes in through the [Manual source](#manual-source) or a [source pipeline](#source-pipelines) and becomes a lead in `new`; the [default pipelines](#default-pipelines) enrich it, read what they found with models and write a readiness score for each service, and the team moves the lead through the board, keeps its contacts and writes its drafts by hand or with their assistant.

## Manual source

The Manual source is always there and always on: it has no switch or Run now, and never runs on a schedule. Add company and Add many are in Settings, Add companies.

- Every add runs the Manual pipeline (seeded as "Manual", a `click` then a `manual` node; see [Engine](#engine)) in the same request, and its outcome comes from that run. When the run does not finish there (the pipeline was saved without a click, with a step before the `manual` node, or it stopped), the add is refused with 409 `{ error: "manual_pipeline", reason }` and nothing is added. A pipeline that subscribes to its `manual` node gets a run for each company added.
- Add company takes one domain, normalised like any source's (a URL such as `https://www.example.com/about` becomes `example.com`). Over the API it is `POST /manual/companies` (`{ domain }`), answering 201 `{ companyId, runId }` with the Manual pipeline's run; Add many is `POST /manual/companies/batch` (`{ entries }`), one run for the whole batch; with `dryRun: true` it adds nothing and answers each entry as it would come out (known or blocked domains flagged, the others `addable`), which the Add many preview uses.
- It checks the domain blocklist.
- It refuses a domain willy already has, saying which pipeline found it first and when, with a link to its lead. A refused add adds nothing to the company.
- Add many takes up to 500 domains or URLs at once, previewing which are known or blocklisted as you type: pasted one per line or separated by commas, spaces or semicolons, or read from a `.txt` or `.csv` file. From a CSV it takes the column with the most domains or URLs below the first row (the first such column on a tie), else the first column, and the company names from a header column called `name` or `company`; a company added with a name keeps it, otherwise it is named by its domain. Editing the list after the upload drops the names. More than 500 entries, or an entry longer than 2048 characters, is refused.
- Each entry of Add many is normalised and checked like a single add; entries that name the same domain count once. Before sending, it previews how many entries are valid and which are invalid and why. After, it lists each entry's outcome: added, already found (with the pipeline, the date and a link to its lead), on the blocklist, or invalid. One refused entry never stops the rest.
- Each add is a run of the Manual pipeline, listed under Runs on its pipeline's page.

## Source pipelines

Each scheduled source is a pipeline with the source's seeded name ("YC directory", "Show HN", "HN Who is hiring", "EuropeanRemote", "EU GovTech catalogue", "TED (RO, GR, IE)", "UK Find a Tender", "UK Contracts Finder"): a `cron` node (off), a `click` node and one `source` node, both triggers feeding the source node. A person starts one with a click, or turns its `cron` on; the interval is the one the source had (a week for EuropeanRemote, a day for the others). The `source` node's `input` carries the source's settings and filters as values, and `maxNew` is 200.

A worker runs the step if it offers the tool, and the companies it finds are admitted like any source's (see [Admission](#admission)), each with its findings:

| Tool            | Reads                                                    | Input                                                             |
| --------------- | -------------------------------------------------------- | ----------------------------------------------------------------- |
| `source.yc`     | The Y Combinator directory                               | `filters`                                                         |
| `source.hn`     | Recent Show HN posts, or the latest Who is hiring thread | `mode` (`show_hn` or `who_is_hiring`), `filters`                  |
| `source.list`   | A Markdown table or CSV at a URL                         | `url`, `format`, `columns`, `extraColumns`, `resolver`, `filters` |
| `source.ted`    | Buyers and winners of EU tender notices on TED           | `countries`, `roles`, `cpv`, `keywords`, `sinceDays` (30)         |
| `source.uk_fts` | Buyers and suppliers of UK Find a Tender notices         | `roles`, `cpv`, `keywords`, `sinceDays` (7)                       |
| `source.uk_cf`  | Buyers and suppliers of UK Contracts Finder notices      | `roles`, `cpv`, `keywords`, `sinceDays` (7)                       |

A source tool returns one entity per registrable domain (the first candidate of a domain wins), each with up to one finding per fact: `source.<tool>.<fact>`, where the tool is `yc`, `hn`, `list`, `ted`, `uk_fts` or `uk_cf` and the fact is `team_size`, `regions`, `country`, `posted_at`, `batch`, `status`, `is_hiring`, `tags` or `extra`, written only when the source has it. The tender tools also write `tender.notices` with the value `{ items: [...] }`, one item per notice (source, notice id, role, title, buyer, URL, publication date, value, currency, deadline, CPV codes, how it matched, notice type) and the first notice's URL as the finding's source. Every finding cites the page it came from.

`filters` must be whole (`maxTeamSize`, `regionsInclude`, `regionsExclude`, `maxAgeDays` and `excludeStatuses`; a partial object is refused), and leaving it out filters nothing. A fact a source does not give always passes a filter. Each run admits at most the 1000 newest entities (newest posting or notice first, undated last); the rest are cut, logged as a count, and not revisited by later runs of that input. The tender tools read the last `sinceDays` days on every run instead of keeping a cursor; admission absorbs the notices it has seen. A value the API would refuse (such as a NUL in a name) drops that entity or finding and is counted in the worker's log, not the run. `source.uk_fts` pauses the tool on a 429 until the time the source named; `source.uk_cf` pauses it on a repeated 403 (after one five-minute wait).

Scheduled sources run as pipelines: turn one on or off, or change how often it runs, on its pipeline's Schedule node in Pipelines. The domain blocklist is in Settings, Add companies.

## Contacts

A contact is a person at a company. willy keeps them per lead, and the people on the team and their assistants add and edit them (see [Contacts](dashboard.md#contacts)).

- A save without a contact id is matched to a contact by name, ignoring case, diacritics and extra spaces, and by any spelling a contact has had, so a rename does not make the old name a new person.
- A new person needs at least one http(s) URL unless someone knows them personally. URLs are stored in one spelling: no `www.`, fragment, trailing slash or `utm_*` parameters.
- A contact keeps at most 20 URLs. A new source of a URL it already has adds a badge to it.
- A draft is marked outdated when its contact was edited or hidden since the draft was written.

## Services

- A fresh install starts with three example services, active and activated.
- A service is unactivated until you first activate it. An unactivated service is fully editable and can be deleted.
- Activating asks for confirmation and freezes its name, pitch, target signals and disqualifiers. An activated service can then only be deactivated; Duplicate on its Details tab opens a new unactivated service prefilled from it.
- A service import is refused when it would change a frozen field. Rules and thresholds in an older export are ignored.

## Engine

A pipeline is a graph of nodes joined by edges from an out port to an in port, saved as numbered versions. A run takes one version over one company, or over none for a pipeline that finds companies, and keeps that version to its end, so a later save never changes a run in flight. One run of a pipeline is active per company, and one without a company. A `branch` node sends the run down its `true` or `false` port by a condition, a CEL expression over the [expression variables](#tool-and-source-nodes). A condition that reads a kind with no finding stops the run at the branch; guard it with `has(view.x)` or `"x" in view`.

| Route                                           | Does                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /pipelines`                                | Every pipeline with its latest version.                                                                                                                                                                                                                                                               |
| `POST /pipelines` `{ name, doc }`               | Creates a pipeline at version 1.                                                                                                                                                                                                                                                                      |
| `GET /pipelines/{id}`                           | The latest graph and the version list; 404 for an unknown pipeline.                                                                                                                                                                                                                                   |
| `GET /pipelines/{id}/versions/{n}`              | One version: `{ version, createdAt, doc }`; 404 for an unknown pipeline or version.                                                                                                                                                                                                                   |
| `PUT /pipelines/{id}` `{ name, doc, basedOn? }` | Saves a new version; 404 for an unknown pipeline. With `basedOn`, the version the edit started from, a newer version answers 409 `changed_since` with that version and when it was saved, and nothing is saved. 400 when it drops a node another pipeline [subscribes to](#output-and-subscriptions). |
| `POST /pipelines/{id}/runs` `{ entity? }`       | Starts a run by click, on a company or with no `entity` on none: 201 `{ runId }`, 409 `active_run` while one is running on it, 409 `no_click_trigger` when the pipeline has trigger nodes but no `click`, 404 for an unknown pipeline or company.                                                     |

### Triggers

A trigger node starts its pipeline's runs. It has no in port and one out port, `out`; a run marks the trigger that started it `done` and every other trigger `skipped`, so only the nodes after the firing trigger run.

| Type        | Config                                                   | Fires                                |
| ----------- | -------------------------------------------------------- | ------------------------------------ |
| `click`     | `{}`                                                     | `POST /pipelines/{id}/runs`          |
| `cron`      | `{ everyMinutes, enabled }`, every 5 to 525600 minutes   | on its interval while enabled        |
| `subscribe` | `{ outputs: [{ pipelineId, nodeId }] }`, 1 to 50 outputs | an emitting node of another pipeline |

A pipeline without trigger nodes runs every node without an in edge on a click, and only a click starts it. A save keeps an enabled cron's next time while its node and interval are unchanged, and otherwise sets it one interval from the save. When a cron is due, the API's scheduler starts a run without a company and sets its next time one interval from then, also when the run was skipped because one is still running or could not start.

### Tool and source nodes

A `tool` node (in port `in`, out port `out`) queues a job that calls one tool, `{ tool, input }`: `tool` is the tool's lower-case name and `input` maps each field of the call's input (1 to 64 characters, at most 50 fields) to a CEL expression of at most 2000 characters. When the node runs, each expression is evaluated and its value becomes that field. An expression sees:

| Variable  | Holds                                                                                                                                                                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `entity`  | the run's company, `{ type, id, domain, name }`; `null` in a run without one                                                                                                                                                                        |
| `view`    | the company's current finding values, by kind; empty without a company                                                                                                                                                                              |
| `results` | the nodes before this one, by node id: `{ type, ports, outcome, findings }`: the node's type, its derived `outcome` (a rule's hit, a rank's scores; `null` for most nodes) and the findings it stored about the company, each with its `evidenceId` |
| `trigger` | what started the run: `{ kind, ... }`, with a click's `userId` and `input`, a subscription's `from`                                                                                                                                                 |

A fixed value is a CEL literal. For example:

```json
{
  "tool": "source.ted",
  "input": {
    "countries": "[\"RO\", \"GR\"]",
    "keywords": "{\"en\": [\"software\"]}",
    "sinceDays": "30",
    "domain": "entity.domain",
    "employees": "view[\"company.employees\"]"
  }
}
```

CEL ints and uints reach the tool as JSON numbers; a value JSON cannot hold (bytes, a timestamp, a duration, an int beyond 2^53) stops the run. Numbers from findings are CEL doubles, so arithmetic with an int literal needs `int(x) + 1` or `x + 1.0`. A save type-checks every expression and refuses a broken one, one naming an unknown variable, one calling `matches()` and one that puts a `map`, `filter`, `all`, `exists` or `exists_one` inside another's body, with the issue under `doc.nodes[i].config.input.<field>`. An expression that fails when the node runs (a missing key, a null entity) stops the run with a reason naming its field, `<node>: input.<field>: <error>`.

A `source` node is a `tool` node that finds companies: the same config plus `maxNew`, 1 to 1000, 200 when left out. It emits, and its result's entities go through [admission](#admission). It usually follows a `click` or `cron` trigger in a run without a company.

### HTTP tools

An HTTP tool is a tool the app defines rather than a worker's code: one HTTP request, sent by a worker that opts in, whose response becomes findings. Its definition, stored at `/http-tools` and edited in Settings, Tools ([Settings tools](dashboard.md#settings-tools)), is:

| Field         | Holds                                                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | the tool's name, starting with `http.` (`http.company_lookup`); only HTTP tools use the prefix, and the name is unique                                                            |
| `description` | what the tool does, 1 to 2000 characters                                                                                                                                          |
| `inputSchema` | the JSON Schema of the call's input, as for any tool; it must compile                                                                                                             |
| `sideEffect`  | true when the request acts outside willy (a webhook): its step is a [side effect](#side-effect-steps)                                                                             |
| `method`      | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`                                                                                                                                         |
| `url`         | an `http` or `https` URL template                                                                                                                                                 |
| `headers`     | up to 20 header names, each with a value template; `Content-Type` is set by the body                                                                                              |
| `body`        | a JSON template sent as `application/json`, or `null` for no body (always `null` on `GET`)                                                                                        |
| `findingMap`  | which findings to store, as an [LLM node's](#llm-nodes) map read over `{ request: { url }, response: { status, body } }`, without `fromPrompt`; empty only for a side-effect tool |

A template is text with `{{input.<field>}}` and `{{secret.<NAME>}}` placeholders and nothing else (no CEL); `<field>` must be a property of `inputSchema` and `<NAME>` is upper case (`A-Z`, digits, `_`). Each placeholder renders as:

- in the URL, the value percent-encoded. The scheme and host are literal: no placeholder comes before the path. In the path, a value that is empty or missing, is `.` or `..`, or holds `/`, as written or once decoded, fails the step for good naming its field; so does any value that cannot be rendered. A secret is refused in the URL, so it never becomes a finding's source.
- in a header, the value as text; a value with a line break fails the step.
- in the body, inside a JSON string, the value escaped for that string, without the quotes: write `{"q": "{{input.q}}"}`. Outside a string, a placeholder must name a `number`, `integer` or `boolean` property and renders as that JSON value (`{"limit": {{input.limit}}}`); any other value fails the step for good. A secret must sit inside a string. A save refuses a body that is not JSON once each placeholder is replaced by a value.

An input value that is not a string renders as compact JSON, and a missing one as empty text. The response body is read as JSON, or as `{ text }` when it is not JSON; a response that is not 2xx fails the step naming the status (a redirect is not followed, so a 3xx fails it too), and one over 1 MiB fails it too. A 4xx other than 408 and 429 fails the step for good; a 429 is retried no sooner than its `Retry-After`; other failures are retried like any step. A request gives up after 30 seconds. A save that breaks a rule answers 400 with the issue under its field; a name another HTTP tool has answers 409 with the issue under `name`.

With `each`, the entry's `value`, `url` and `quote` point into each item of that array, not into the whole output, so `/request/url` cannot be reached from an item: a list-returning tool needs a URL in each item.

For example, with `findingMap: [{ "kind": "company.employees", "value": "/response/body/employees", "url": "/request/url" }]`:

```json
{
  "name": "http.company_lookup",
  "method": "POST",
  "url": "https://api.example.com/v1/companies/{{input.domain}}",
  "headers": { "Authorization": "Bearer {{secret.LOOKUP_KEY}}" },
  "body": "{\"domain\": \"{{input.domain}}\"}"
}
```

A worker offers HTTP tools only with `WILLY_WORKER_HTTP_TOOLS=1`, reading each secret from `WILLY_HTTP_SECRET_<NAME>` (see [HTTP tools](operating.md#http-tools)), and runs them in its keyed-API lane. It lists the definitions when it starts and again every minute; an edited definition reaches a running worker within that minute, and a deleted one is no longer offered, listed on the editor's palette or claimed.

### Side-effect steps

A tool a worker declares `sideEffect` acts outside willy (it sends a message or calls a webhook), so willy never runs its step twice. A step is a side effect when the session that claims it declares one of its tools so; each session's own declaration counts, so two workers under one token may differ. A side-effect step is never retried: a failed attempt fails the step and stops the run at its node with the error. When willy cannot tell whether the action happened, the step fails with its outcome unknown and the run stops with that reason:

- `outcome unknown: lease expired`: the worker stopped heartbeating while it held the step.
- `outcome unknown: released (<reason>)`: the worker gave the step back, for example while stopping (`worker stopping`) or on a used-up quota.

The outcome also reads unknown for a step that never ran: a worker that releases a job it is not running, or a claim whose response never reached the worker, ends the step the same way. Check the outside system before starting the run again. A person's stop does not abort an action already running: the worker finishes it, and its result is ignored.

### LLM nodes

An `llm` node (in port `in`, out port `out`) queues a job that asks a model a question: `{ connectors, system, prompt, outputSchema, findingMap }`. `connectors` lists 1 to 10 models (`llm:<provider>:<model>`, optionally ending in `:search`), and the job goes to a worker offering any of them; a run whose models no live worker offers reads `waiting`, with the list as its reason. `system` (at most 20000 characters) and `prompt` (1 to 50000) are templates, `outputSchema` is the JSON Schema the answer must fit and `findingMap` says which findings to store from it: per entry a finding `kind`, JSON Pointers to its `value`, `url` and optional `quote` in the answer, and an optional `each` pointing at an array, which stores one finding per item with the pointers read inside the item; `fromPrompt` and `cites` keep only what the model was given, and `searched` records whether the call searched ([web search](operating.md#model-steps-and-web-search)). `system` and `prompt` together may render to at most 400000 characters; a longer rendering stops the run at the node. An entry with `fromPrompt: true` keeps only the items whose `url`, and `quote` when mapped, appear in the text the model was given.

A template is text with `{{ expression }}` parts, each a CEL expression over the same [variables](#tool-and-source-nodes) as a tool input, replaced by its value: a string as it is, a list of strings as paragraphs separated by a blank line, anything else as compact JSON. Text without `{{` is used as written. A save refuses an expression that does not type-check, an unclosed `{{` and an `outputSchema` that does not compile, with the issue under `doc.nodes[i].config.system`, `.prompt` or `.outputSchema`. An expression that fails when the node runs stops the run with a reason naming the field and the expression, `<node>: prompt: {{ expression }}: <error>`.

### Output and subscriptions

An `output` node (config `{}`, in port `in`, no out port) emits the run's company: every pipeline with a `subscribe` trigger on that node starts a run on it, in the same transaction, subscribers in pipeline id order. A subscriber already running on the company is skipped. An `output` in a run without a company stops the run. Subscriptions are read when the output fires, so a run on an older version delivers to the subscribers saved now.

A save refuses, with issues under `doc.nodes[i].config.outputs[j]`, a subscription to a pipeline that does not exist, to a node its latest version does not have, to a node that does not emit, or one that closes a cycle: a pipeline may not subscribe to itself or to any pipeline its own output reaches. One active run per company and pipeline does not stop a loop once a pipeline has a step node, so this refusal is what keeps delivery finite.

A save of a pipeline that drops a node another pipeline subscribes to, or keeps its id on a type that does not emit, is refused too, with one issue under `doc` per subscribing pipeline and node: `<pipeline> subscribes to node <id>; remove that subscription first`.

Delivery runs in the transaction of the event that emitted, so two deliveries nested in one another can deadlock. Postgres aborts one: when a step's result started it, the result is not recorded and the step is retried (a [side-effect step](#side-effect-steps) instead fails with its outcome unknown); when a Manual add started it, the add fails and nothing of it is kept, so it can be repeated.

### Approval nodes

An `approval` node (`{ question }`, 1 to 500 characters; in port `in`, out ports `approved` and `rejected`) holds its run until a person decides: the node reads `held`, its run reads `waiting` with the reason `waiting for a person`, and the question shows on the run and on the [Approvals page](dashboard.md#approvals). Approving takes `approved` and rejecting takes `rejected`; the run then goes on, and a rejection does not stop it. The node's outcome records `{ decision, note, by, at, via }`: `approve` or `reject`, the optional note, the deciding user, when, and `dashboard` or `mcp`. A held approval keeps its run active with no time limit, so while it waits the pipeline starts no other run on that company: a subscriber run is skipped as already running. In a run without a company, the pipeline starts no other run at all until it is decided: every `cron` firing and Run now is skipped as already running. Stopping the run, by a person or because another step failed, closes the held node as failed (`run stopped`), and a decision after that is refused.

`GET /approvals` (optional `runId`, and `nodeId` with it, to list only that run's or node's) returns `{ items, total }`: the held approval nodes of running runs, oldest first, at most 100, each with its run, node, question (from the run's version), pipeline name and version, company (`null` for a run without one) and `heldSince`, and `total` counting them all. `POST /runs/{id}/nodes/{nodeId}/decision` `{ decision: "approve" | "reject", note? }` (a note of at most 1000 characters) decides one and returns its outcome (200); 404 for an unknown run or a node that is not an approval, 409 `not_waiting` for one already decided or whose run stopped.

### Broadcast nodes

A `broadcast` node (`{ subject, payload? }`, in port `in`, out port `out`) tells consumers outside willy what a run did. `subject` is 1 to 8 parts joined by dots, each of `a-z`, `0-9`, `_` and `-`; `payload` is an optional CEL expression of at most 2000 characters over the [expression variables](#tool-and-source-nodes). Once the run's transaction commits, the API publishes on the NATS subject `broadcast.<subject>`:

```json
{
  "pipeline": { "id": "<pipeline id>", "version": 3 },
  "run": "<run id>",
  "node": "<node id>",
  "entity": { "type": "company", "id": "<company id>" },
  "payload": { "any": "JSON value" },
  "at": "2026-12-11T09:30:00.000Z"
}
```

`entity` is `null` in a run without a company, `payload` is `null` without an expression, and `at` is when the node ran. The node records no outcome.

- Delivery is best effort: each message is published once, to the consumers connected at that moment. When NATS is not configured, not connected yet, unreachable or drained at shutdown, or the publish fails, the message is dropped (counted in `willy_broadcasts_total`, logged), never retried, and the run goes on; a failed publish drops only its own message. A broadcast from work that rolled back (a step result that was refused, a node that failed) is never sent.
- A payload whose JSON is over 64 KiB (in UTF-8), or an expression that fails when the node runs, stops the run at the node, with the reason `<node>: payload: <error>` for the expression. Values convert as for a tool input.
- A save refuses a subject outside that pattern and a payload expression that does not type-check, with the issue under `doc.nodes[i].config.subject` or `.payload`.

Consumers connect with their own credentials ([NATS consumers](operating.md#broadcast-consumers)).

### Contact and intake nodes

Both have in port `in` and out port `out`.

- **`leader_contacts`** (config `{}`) merges the company's `fact.leaders` into its [contacts](#contacts), matched by name as a save is. Each leader's URL, or the fact's source URL when the leader has none, is added unverified with a "leader fact" badge; a leader role (`founder`, `ceo`, `cto`) gives the role kind, any other role is the title. A new person without an http(s) URL is skipped. Fields a person set and URLs a person removed are kept as they are, and a hidden contact stays hidden. A company without `fact.leaders` gets nothing; a run without a company stops at the node.
- **`intake`** picks existing companies by a filter and emits them, in a run without a company after a `click` or `cron` trigger; pipelines subscribed to it run over each. Only companies with a lead that is `new`, `ready`, `contacted`, `replied` or `talking` are picked, and never one with an active run of a pipeline subscribed to the node, so such a company takes no slot. Every field but `limit` is optional and the ones given must all hold:

  | Field                                                     | The company                                                                                                                                             |
  | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `finding` `{ kind, olderThanDays?, withinDays? }`         | has an unflagged finding of `kind` whose newest `seenAt` is older than, or within, that many days (1 to 3650)                                           |
  | `changedSinceEmitted` (a kind)                            | has an unflagged finding of that kind, stored after the last time this node emitted the company, or this node never emitted it                          |
  | `storedAfterRunOf` `{ kind, runOf }`                      | has an unflagged finding of `kind` whose newest was stored after the run that wrote the newest unflagged `runOf` finding started, or no `runOf` finding |
  | `notEmittedWithinDays` (1 to 3650)                        | was not emitted by this node in that many days                                                                                                          |
  | `created` `{ withinDays?, olderThanDays? }`               | was first seen within, or longer ago than, that many days                                                                                               |
  | `modified` `{ withinDays?, olderThanDays? }`              | had its newest unflagged finding stored within, or longer ago than, that many days; a company with no finding is older than any bound and within none   |
  | `condition` (CEL, true or false, at most 2000 characters) | satisfies the expression over `entity`, `view`, `seenAt` and `now`                                                                                      |
  | `limit` (1 to 200, required)                              | the most companies emitted per firing                                                                                                                   |

  Candidates come least recently modified first, companies with no findings before any, then by id. The filters run in the database; `condition` runs over each candidate's view until `limit` companies match or 1 000 candidates were read. The node's outcome is `{ matched, scanned, capped }`, and `capped` is true when the scan stopped at 1 000 before `limit` matched: narrow the filters so the condition has fewer candidates to read. "Emitted by this node" means a subscriber run it started, whether that run finished, failed or was stopped; a company whose subscriber run was skipped because one was active is not counted. `seenAt` maps each kind in the view to when it was last seen, and `now` is the run's time, both CEL timestamps: `"research.brief" in seenAt` tests a kind (`has()` takes no dotted key) and `now - seenAt["research.brief"] > duration("720h")` compares ages.

### Rule, fit and readiness nodes

Each has in port `in` and out port `out`. A rule's hit and a rank's scores are not findings: they are the node's `outcome`, which later nodes read in `results`.

- **`rule`** (`{ label, condition, effect, service? }`: a label of 1 to 120 characters, a CEL condition over the [expression variables](#tool-and-source-nodes), an effect `{ kind: "points", points }` with 1 to 100 points or `{ kind: "disqualify" }`, and an optional service slug that binds it to one service) evaluates its condition and records `{ label, matched, effect, service }` as its outcome, `service` `null` when the rule holds for every service. A save refuses a condition that does not type-check or does not yield true or false, with the issue under `doc.nodes[i].config.condition`. A condition that fails when it runs (a missing kind) stops the run at the rule, as at a branch; guard it with `"kind" in view`.
- **`fit`** (`{ service, connectors, guidance? }`: a service slug, 1 to 10 models as for an `llm` node, and up to 2000 characters of guidance) queues a model call that judges one service against the company. It makes no call, and settles `done` with the outcome `{ declined: true }` so the nodes after it still run (the pipeline's counts and the run's own nodes read it as `skipped`), when the service is missing or not active, or when an earlier rule that holds for every service or for this one matched with `disqualify`. The model reads the service (name, pitch, target signals as `t1`, `t2`, …, disqualifiers), the company's name and domain, the guidance between `<guidance>` tags and a dossier: one line per finding of the company's [view](#the-views-derived-kinds), `[<ref>] <kind> (<source url>, seen <day>): <value as JSON>`, where the ref is the first 12 hex digits of the finding's evidence id. A derived kind's line replaces the lines of every kind it is derived from (`fact.leaders` replaces each producer's `*.leaders`); flagged findings, earlier fits, `site.final_url`, `site.links`, `site.feeds` and `source.manual` are left out. A value is cut at 3000 characters, except a `research.brief`, whose line holds its markdown (without its sources) cut at 20000 characters and written as one JSON string, so no line of the brief reads as another finding; past 60000 characters in all the longest lines are dropped, the brief last, and the prompt says how many. With an empty dossier the answer cites nothing. The answer must cite only the dossier's refs and rate every target signal (`none`, `weak`, `partial`, `strong`), or give a score from 0 to 100 when the service has none; it is stored as one `fit` finding with the company's site as its source.
- **`rank`** (`{ weights: { fit, rules } }`, each 0 to 1, by default 0.8 and 0.2, not both 0) scores every service active when it runs that has an earlier `fit` finding or a matched rule hit; any other service gets no score. A service's rule hits are the matched earlier rules that hold for every service or for it; its fit is the newest earlier `fit` finding for it, the one with the greater evidence id when two were seen at once. Its fit score is the share of the best possible ratings (`strong` 3, `partial` 2, `weak` 1, `none` 0; a rating without citations counts as `none`), or the fit's own score; its rule points are the sum of its points hits, at most 100. The score is 0 when a rule disqualifies the service or the fit names a disqualifier, else the weighted mean of the parts it has: the fit score when it has a fit, and the rule points (0 when none matched) when an earlier points rule that holds for it ran, matched or not; 0 when the weights of the parts it has are 0. Points are averaged with the fit, not added to it, and a matched points rule only ever raises the score: with the default weights, a fit of 90 and a matched 10-point rule score 0.8 × 90 + 0.2 × 10 = 74, and the same fit with that rule unmatched scores 0.8 × 90 + 0.2 × 0 = 72. Its outcome is `{ weights, services: [{ service, score, disqualified, fitScore, rulePoints, hits, fitEvidenceId }] }`.
- **`readiness`** (`{ services }`: `"all"` or 1 to 50 service slugs) writes a readiness row for each service an earlier rank scored, when the service is active and selected (a rank that was skipped scores nothing, and with no rank scoring nothing is written): the score, whether it is disqualified, the run and node, and a detail holding the pipeline's id, name and version, the weights, the fit score, the rule points and hits, a copy of the fit, with each target key (`t1`, …) in its claims' texts replaced by that target signal's text, and each ref the fit cites resolved to its evidence id. Rows are only added, so a later edit of the pipeline or a service changes none; a company's readiness for a service is its latest row, read only for services active now. Writing touches the lead and its card. The node fails in a run without a company and when two earlier ranks score one service.

### The view's derived kinds

`GET /entities/{type}/{id}/view`, a node's `view` and the CEL `view` hold the latest unflagged finding of each kind, a person's before a step's. A step's finding always has a `source.url`; a person's may have none, and a fit's dossier then reads `entered by a person` in its place. The engine also derives kinds from a registered policy, of one of three forms:

- `{ kind, firstOf }`: the entry for `kind` is the finding of the first kind in `firstOf` that has one (and counts as present), and is absent when none has.
- `{ kind, unionOf, key, cap }`: the `items` of each member's current finding, in member order, the first item per `key`, cut at `cap`. Each item gains a `url`, the source URL of the finding it came from, unless it has one. The entry carries the evidence id, source and time of the first member that contributed, and is absent when no member has an item.
- `{ kind, unionRows }`: the `items` of every unflagged finding of `kind` about the entity, not only the latest, the first item per the values of `unionRows.keyFields`, newest first by `unionRows.newestField` (an ISO string) and then by the finding's time, cut at `unionRows.cap`. The entry carries the newest finding's evidence id, source and time.

A person's finding of `kind` itself beats the derivation, so a correction is made on the derived kind (`fact.team_size`, not `jsonld.team_size`): a person's finding of a member kind beats only that member's step finding, and a member earlier in `firstOf` still wins over it. Willy's fact kinds skip an empty list and a `null`, so a member with `{ items: [] }` does not win.

Company facts are derived this way, in this order (a source that is not there is skipped):

| Derived kind        | Policy                                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| `fact.team_size`    | first of `search_read.team_size`, `wikidata.team_size`, `jsonld.team_size`, `pages_read.team_size`             |
| `fact.headquarters` | the same four kinds with `headquarters`                                                                        |
| `fact.founded`      | the same four kinds with `founded`                                                                             |
| `fact.industries`   | first of `wikidata.industries`, `search_read.industries`, `pages_read.industries`                              |
| `fact.leaders`      | union of `search_read.leaders`, `wikidata.leaders`, `jsonld.leaders`, `pages_read.leaders`, by name, at most 5 |
| `tender.notices`    | union of every finding's items by `source`, `noticeId` and `role`, newest `publishedAt` first, at most 20      |

### Subject findings

A finding is stored on the run's company unless it names a `subject`: a company by `{ type, id }` or by `{ type: "company", domain }`, which must already exist. A subject never creates a company. A finding with no company to land on (an unknown company, a subject that is not a company, or no subject in a run without a company) makes the whole result invalid, and nothing of it is stored.

### Default pipelines

willy seeds its default pipelines at start, once per pipeline: a seeded pipeline is never seeded again or rewritten, even after a person edits it, and a default pipeline added in a later version is created on the next start. A default pipeline whose subscriptions a save would refuse (say, it subscribes to a node a person removed) is logged as an error and tried again at the next start; the other default pipelines are still created. So is one whose document does not fit the node types, and one built from a default pipeline that is not seeded yet. If the record of seeded pipelines cannot be read, nothing is seeded and an error is logged. A pipeline seeded earlier keeps its own subscriptions, so a source pipeline added later reaches it only once a person adds it to its `subscribe` node. The default pipelines are "Manual", one per scheduled source (see [Source pipelines](#source-pipelines)), the three in [Enrichment pipelines](#enrichment-pipelines) and the six in [Model pipelines](#model-pipelines).

### Enrichment pipelines

Three default pipelines enrich every company a source or the Manual pipeline adds: each company they emit starts a run of "Enrich and facts".

- **Enrich and facts** subscribes to each source pipeline's `source` node and the Manual pipeline's `manual` node. `enrich.dns`, `enrich.http` and `facts.wikidata` start together. A branch on whether this run's `enrich.http` found a `site.final_url` sends a company with a site to `enrich.pages` (given that URL), and then `enrich.subdomains`, `enrich.jobs` and `enrich.status` run in parallel, jobs and status reading the links the pages found in this run. A company with no site skips them, whatever an earlier run found. All paths end at one `output`, which runs once every path before it has finished or been skipped, so a company without a site still reaches it.
- **GitHub** subscribes to that `output`; `enrich.github` runs only when the view's `site.links` holds a list of GitHub links (any other value, such as one a person entered, counts as none).
- **Posts** subscribes to that `output` and runs `posts.feeds` (the feeds the pages found, or the usual feed paths when none or when `site.feeds` holds no list of items) and `posts.hn`.

A step whose tool no worker offers leaves its node `waiting` with the missing capability, and the run continues when a worker offers it. Its `output` waits for every step, so GitHub and Posts wait too: a worker without `subfinder` holds "Enrich and facts" and its subscribers until one that has it offers `enrich.subdomains`. Facts such as `fact.team_size` come from the findings these tools store (see [The view's derived kinds](#the-views-derived-kinds)).

### Model pipelines

Six default pipelines follow the enrichment: two read it with models (facts, research and traits), one fits and ranks, one turns leaders into contacts, and two re-run research and fit on a schedule. The `cron` of Research refresh and of Refit is seeded off.

- **Facts from search and pages** subscribes to the `output` of "Enrich and facts". `web.search` looks the company up (its name, its domain and "company employees headquarters founded", five results, never its own site) and `site.pages` reads its site (only when the view holds a `site.final_url`). When a path finds something to read, an `llm` node gives the model the documents as `<document url="…">` blocks and asks for the company's team size, headquarters, founding year, leaders and industries. Each fact is a list of at most one item with its own `url` and `quote`, stored as `search_read.<fact>` or `pages_read.<fact>` only when both are in the prompt; the view prefers `search_read` over Wikidata and the site's JSON-LD and reads `pages_read` last (see [The view's derived kinds](#the-views-derived-kinds)). The check confirms that the URL and the quote occur in the text the model read, not that the page is right. A fact the model did not find writes nothing. Both paths end at one `output`; without a worker offering `web.search`, the run waits at that node while the pages path goes on.
- **Contacts from leaders** subscribes to the `output` of "Enrich and facts" and of "Facts from search and pages" and runs a `leader_contacts` node.
- **Research refresh** has a `cron` (every 1440 minutes, off) and a `click`, both into an `intake` node: companies whose `research.brief` is older than 30 days and that this node did not emit in the last 30 days, at most 100 per firing. The least recently modified companies (newest finding of any kind oldest) come first, and a company is picked again only after 30 days, so one whose refresh keeps failing does not take the same slots every day.
- **Refit when research is newer** has a `cron` (every 1440 minutes, off) and a `click`, both into an `intake` node with `changedSinceEmitted` `research.brief` and `storedAfterRunOf` `{ kind: "research.brief", runOf: "fit" }`, at most 100 per firing: companies with a brief stored after their latest fit's run started (so a fit queued before the brief counts as older, even when it finished later), or with a brief and no fit, and that this node has not already sent since the brief changed. A company without a `research.brief` is never picked. A refit whose run fails is not tried again until the next brief.
- **Research and traits** subscribes to the `output` of "Enrich and facts" and to the `intake` node of "Research refresh". Its `research` node asks a model for a brief of about 550 words, searching models listed first, then local ones; the prompt carries the pages willy read (the view's `site.pages`, which `enrich.pages` stores) when it holds any. A searching model is told to search first and cites what the search found and those pages; a model without search writes only from those pages and lists only them. Sources whose URL is in neither are removed with their links in the brief, and a brief with none left fails the attempt, which is retried. The stored brief records `searched`, whether the call searched the web; the lead page and the assistant say "written without web search" when it did not. The brief has one "Buyer situation" section for each of the first 20 services active when willy first started (names cut to 80 characters, pitches to share 8 000); the node stores it as one `research.brief` `{ markdown, sources: [{ n, url, title, quote }], searched }` (a brief of at most 20 000 characters, a title and a quote of at most 300, 1 to 20 sources) whose URL is the first source. Its `traits` node reads that brief from the run and stores `research.traits` `{ items: [{ trait, value, reason, url }] }`, the answers it can give from the brief, kept only when the URL is in the prompt. A service added later gets its section by editing the `research` node's `system`.
- **Fit and readiness** subscribes to the `output` of "Enrich and facts" and of "Research and traits" and to the `intake` node of "Refit when research is newer", so a company is fitted after its enrichment and again once its research brief lands or when Refit picks it, and has a `click` to refit one company by hand. A `too_large` rule disqualifies every service when the company's `fact.team_size` count is a number over 200 (any other value, such as one a person entered, matches nothing); then one `fit` node per service active when willy first started (`fit-<slug>`) judges that service, `rank` scores every active service that has a fit or a rule hit (weights 0.8 for the fit and 0.2 for rule points) and `readiness` writes a row for each. An edge from `too_large` straight to `rank` lets the run reach `rank` with no fit node, and with no active service at seeding the pipeline has none and scores nothing. One run per company is active at a time: when research ends while the company's fit run from enrichment is still running, that refit is skipped, and Refit (or a click run on the company) then fits it with its brief. A service added or activated later gets no fit, and no readiness row unless a rule matches for it, until a `fit` node for it is added to the pipeline ([editor](dashboard.md#the-pipeline-editor)).

The nodes list their models, which a worker must offer for the node to run (see [LLM nodes](#llm-nodes)): the readers and `traits` `llm:ollama:qwen3:14b`, `llm:ollama:qwen3:32b`, `llm:anthropic:claude-sonnet-5-5` and `llm:deepseek:deepseek-flash`; `research` `llm:anthropic:claude-sonnet-5-5:search`, `llm:deepseek:deepseek-flash:search`, `llm:ollama:qwen3:14b` and `llm:ollama:qwen3:32b`; the `fit` nodes the same models as the readers. Change them by editing the pipeline's node.

### Tools

A worker offers each tool as the capability `tool:<name>` (see [Worker tools](operating.md#worker-tools) for what each needs and its lane). The source tools are in [Source pipelines](#source-pipelines).

| Tool                | Returns                                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enrich.dns`        | DNS, mail and domain security findings                                                                                                                  |
| `enrich.http`       | The site's headers and `site.final_url`, absent when there is no site, a parking page or a redirect to a site that identifies no one company            |
| `enrich.pages`      | `site.links`, `site.feeds`, `site.meta`, `site.org`, `site.pages` (as `site.pages` gives it), `jsonld.*` facts and security.txt                         |
| `site.pages`        | `site.pages`: the text of the home, about, team, careers and sitemap pages, at most 10 pages of 3000 characters each                                    |
| `enrich.subdomains` | Subdomains with hosting, security headers, TLS and end-of-life software                                                                                 |
| `enrich.jobs`       | Hiring signals from the careers pages                                                                                                                   |
| `enrich.status`     | Status page history                                                                                                                                     |
| `facts.wikidata`    | `wikidata.team_size`, `.headquarters` and `.founded` when it states them; `.leaders` and `.industries` always, empty when it states none or has no item |
| `enrich.github`     | The organization's languages and infrastructure files                                                                                                   |
| `posts.feeds`       | `posts.feed`: recent items from the feeds                                                                                                               |
| `posts.hn`          | `posts.hn`: Hacker News stories that link to the site                                                                                                   |
| `web.search`        | `search.results`: the results of one query; none when there are none. "Facts from search and pages" calls it, and each run spends one metered search    |
| `http.<name>`       | What an [HTTP tool](#http-tools)'s finding map stores                                                                                                   |

#### Findings the tools return

A kind is `<group>.<type>`, such as `dns.mx_provider` or `site.links`; an expression reads it as `view["<kind>"]`, or from `results["<node>"].findings` for what a step of the same run returned.

- A list kind is `{ items: [...] }`, each item carrying its fields, its `url`, a `strength` and sometimes `evidence`. A single kind is its fields plus `strength`: `view["dns.dnssec"].signed`.
- A tool answers every list kind it owns, so one with nothing to report is `{ items: [] }`, which replaces the older answer.
- `site.final_url` is the URL as a string, present only when the site answered on its own or another company's site. `site.links` is `{ careers, github, status }`, each a list of URLs. `site.feeds` is `{ items }`, a list of feed URLs.
- A kind a run did not produce is not in the view, and reading it stops the run: guard it with `"kind" in view`.

### Admission

A source node returns the companies it found as entities, each with its findings; only a source node may return entities, and a source returns no findings outside them (either is an invalid result). Admission takes them in the same transaction:

- Entities naming the same domain count once; a domain on the blocklist is dropped.
- Unknown domains become companies, at most the node's `maxNew` per result in domain order, named by the entity's name or else the domain, each with its lead in `new`; the rest come back on a later run.
- Each created or known company gets the entity's findings as evidence, except a finding whose kind's current step finding about it has the same value and URL, so a repeated run does not grow evidence while a changed value is stored. A domain another run creates at the same moment counts as known. The `manual` node stores findings only on the companies it creates.
- Only the companies created start the runs of the source's subscribers; a known company starts none.
- Each company whose findings are stored is found by the node's pipeline: the first time a pipeline finds a company it records where (the URL of the entity's first finding, else `https://<domain>`) and when, and a later find by the same pipeline changes nothing. A company a second pipeline finds refreshes its card and lead page. A blocklisted domain and one over `maxNew` are found by no pipeline, and a known company the `manual` node refuses is not found by Manual.
- The node records what it came to: the companies created, the domains blocklisted and how many were known.

The `manual` node (config `{}`, in port `in`, out port `out`) is a source of at most 500 companies. It reads the click that started its run, `{ rows: [{ domain, name? }] }` with 1 to 500 rows, and returns each row with one `source.manual` finding (`{ addedBy }`, the user who clicked, cited as `https://<domain>`). A run not started by a click, or input of another shape, stops at the node with the reason.

A save is refused with `{ error: "invalid_request", issues }`, each issue under `doc`, for an unknown node type, a bad node config (a branch condition that is not true or false, an expression that does not type-check or uses `matches()`), an edge to a missing node or port, a duplicate edge or node id, a cycle, or, in a pipeline with trigger nodes, a node that is not a trigger and has no in edge.

`GET /entities/company/{id}/runs?limit=` lists the company's newest runs (20 unless `limit`, at most 100), newest first, each with its pipeline's name, what started it (`click`, `cron` or `subscribe`, and for `subscribe` `startedBy`, the pipeline whose output started it), the company's name and its nodes in flow order with state (a queued node whose job a worker holds reads `running`), out ports, timings, error and evidence count. A running run reads `waiting` while a queued step's job needs capabilities that no single live worker session offers in full (the node's `waitReason` names it) or while a node is `held` for a person (`waiting for a person`, with the node's `question`), `queued` while all its jobs wait for a worker that is there, and `running` otherwise. 404 for an unknown company; any entity type but `company` is 400.

`GET /pipelines/{id}/runs?version=&node=&nodeState=&cursor=&limit=` lists the pipeline's runs the same way (20 unless `limit`, at most 100), newest first, source runs included with no company. `node` keeps the runs that have that node, and `nodeState` (`pending`, `queued`, `waiting`, `running`, `done`, `skipped` or `failed`, 400 without `node`) those whose node is in that state: a count's `waiting` is a run node's `queued` with a `waitReason` or a `held` node, `running` is one whose job a worker holds, and `queued` is a queued node that is neither. 404 for an unknown pipeline or version.

`GET /runs/{id}` returns one run in the same shape with each node's job `attempts`, `connector` (the entry of an any-of set the lease chose) and `usage`, what a source node `admitted` (counts of companies created, domains blocklisted and companies known), an approval node's `decision` (`{ decision, note, by, at, via }` with `by` the decider's name; `null` for other nodes and before a decision), and its `evidence`: the first 50 findings about companies by kind, each with the company it is about, while `evidenceCount` is all of the node's findings about companies. 404 for an unknown run.

`POST /runs/{id}/stop` stops a running run (204): it reads `stopped` with the reason `stopped by a person`, its queued jobs are cancelled so no worker takes them, its queued and held nodes read `failed` and its pending nodes `skipped`, and its entity can start the pipeline again. A job a worker holds at the time finishes there, and its result is ignored; if the worker gives it back instead, it is cancelled. 409 `not_running` for a run already done or stopped, 404 for an unknown run.

`GET /entities/company/{id}/view` returns the company's current finding of each kind: a person's finding first, then the most recently seen, never a flagged one. `POST /entities/company/{id}/evidence` `{ kind, value, source?: { url?, quote? } }` stores a person's finding under the signed-in user (201 `{ evidenceId }`), with or without a source; a kind that is not lower-case dotted segments, a `null` value or a URL that is not http(s) is refused with issues under `kind`, `value` or `source.url`. A step or a source may store a `null` value; a person clears a wrong fact by flagging it. `PUT` and `DELETE /evidence/{id}/flag` flag or unflag a finding (204; 404 for unknown evidence); a flagged finding drops out of the view.

`GET /entities/company/{id}/facts` returns what is held about the company as the lead page shows it, one row per kind a fit reads, in kind order: `current`, the view's finding of that kind (or `null` when every finding of it is flagged), and `flagged`, its flagged findings, newest first and at most 10. A derived kind always stands in place of the kinds it is taken from, with `current: null` when none of them has a value, and their flagged findings list under it; a fit's dossier leaves those kinds out the same way. `combined` is true for a kind whose value is put together from several findings (`fact.leaders`, `tender.notices`), where a flag removes only the finding shown. Each finding carries the `kind` it is stored under and `by`, the person who entered it (`null` for a step's). 404 for an unknown company. Adding a finding and flagging or unflagging one update the company's open lead page live.

`GET /pipelines/{id}/counts?version=` returns the version's nodes (the latest unless asked) in flow order, each with its type, how many of the version's runs have the node `pending`, `queued`, `waiting`, `running`, `done`, `skipped` or `failed` (zeros included, nodes no run reached too) and the `waitReasons` of its waiting jobs and held nodes; a count's `waiting` is a run node's `queued` with a `waitReason` or a `held` node, `running` is one whose job a worker holds, `skipped` includes a node that declined, and only runs still running wait or run. Beside them, `active` lists every version of the pipeline that has running runs, newest first, with how many. 404 for an unknown pipeline or version. `GET /pipelines` adds `runs: { active, waiting }` to each pipeline: its running runs, and those with a waiting node; and `seed`, the default it was seeded from (`fit`, `manual`, ...), absent for a person's own pipeline and kept after a rename.

# Glossary

The words willy uses, with one meaning each. When code, docs or a conversation use one of these words, it means what is written here.

## Leads

- **Company**: an organisation willy knows of, identified by its domain.
- **Source**: a pipeline that finds companies: a `source` node reads a job board, a launch list, a hiring thread or tender notices; the Manual pipeline is a person adding companies by hand.
- **Found by**: the pipelines that found a company, each with where and when it first found it; a card and the lead page show it as "Found in", and Ready can be filtered by it.
- **Lead**: a company you might sell to, with a status, a readiness score per service and a history.
- **Tender**: a public contract notice; its buyer and its winners become leads, each carrying the notice in a `tender.notices` finding.
- **Lead status**: where a lead stands: `new`, `ready`, `contacted`, `replied`, `talking`, `won`, `lost`, `cold`, `disqualified`, `do_not_contact`.
- **Prospect**: a lead nobody has contacted yet and that is not ruled out: status `new`, `ready` or `cold`, without having been `contacted` since it was last re-qualified (or ever, when it never was). `cold` is yours to set and to lift.
- **Re-qualify**: your reset of a lead that is not a prospect back to Ready: moving it to `ready` lands it there, its earlier contact no longer counts, and its history is kept.
- **Ready**: a lead a person moved to `ready`, or a `new` lead whose best readiness score for an active service is at or above the cutoff; the board lists them best score first, and willy never moves a lead's status.
- **Probably cold**: a lead with no activity for the days set in Settings, Leads; a flag on its card, not a status.
- **Transition**: one change of a lead's status, recorded with who made it, when, and for `contacted` and `won` which services.
- **Live update**: a changed object pushed to open, visible tabs; a tab that is not live refreshes when it regains focus.
- **Entry**: something logged on a lead by a team member, optionally with attachments.
- **Contact**: a person at a company: name, title, roles, email and the URLs where they were found.
- **Contact role**: the kind of person a draft is for: founder, executive, technical, sales, product, other.
- **Addressee**: the contact a draft is for; any contact of the lead may be chosen.

## Pipelines

- **Pipeline**: a graph of nodes joined by edges that decides what happens to a company: where it is found, what is collected about it, how it is judged. People build and edit pipelines in the dashboard's editor.
- **Default pipeline**: a pipeline willy creates at start, once, and never rewrites afterwards: Manual, one per scheduled source, enrichment, facts, research, contacts, fit and readiness.
- **Version**: one saved state of a pipeline; every save makes the next number. A run keeps the version it started on.
- **Node**: one box of a pipeline, of a type with its own settings and ports. The types are trigger (`click`, `cron`, `subscribe`), `manual`, `source`, `intake`, `tool`, `llm`, `branch`, `rule`, `fit`, `rank`, `readiness`, `leader_contacts`, `broadcast`, `approval` and `output`.
- **Trigger**: a node that starts a pipeline's runs: a click, a schedule, or another pipeline's output.
- **Step**: a node that runs on a worker (`tool`, `source`, `llm` and `fit`), queued as a job; the other nodes run in the API as the run advances.
- **Run**: one pass of a pipeline version over a company, or over no company when it finds companies or picks them; a pipeline has at most one active run per company, and one without a company. A run reads `queued`, `waiting` (with its reason), `running`, `done` or `stopped`.
- **Source node**: a step that returns companies, each with findings; admission turns them into companies and leads.
- **Admission**: how a source node's companies come in: blocklisted domains are dropped, unknown domains become companies with a lead in `new`, and each company's findings are stored.
- **Intake**: the node that picks existing companies by a filter (findings, age, last emission, a condition) and emits them to the pipelines subscribed to it; Research refresh and Refit use it.
- **Output**: the node that emits a run's company to every pipeline with a `subscribe` trigger on it.
- **Approval**: a node that holds its run until a person approves or rejects its question, on the Approvals page or through the assistant; the run then goes on along the `approved` or `rejected` path.
- **Held**: the state of an approval node waiting for a decision; its run reads `waiting`, "waiting for a person", and keeps its company's one active run of that pipeline until decided or stopped.
- **Broadcast**: a message a `broadcast` node publishes for programs outside willy once its run's work commits, best effort: a consumer that is not connected misses it.
- **Finding**: what a step returns: a kind and a value and, for a step's finding, the page it came from, with a quote when it has one; a company's findings are all willy knows about it.
- **Evidence**: the stored findings, one row each, with the run and node that wrote them; a row's value is never rewritten; only its flag changes.
- **Current view**: a company's latest unflagged finding of each kind, a person's before a step's; rules, branches, fits and the dashboard read it.
- **Correction**: a finding a person enters; it stands in place of what the pipelines found.
- **Flag**: marks a finding as wrong ("wrong?"): it drops out of the current view and stays listed, and fits already made are not recomputed.
- **Fact**: team size, headquarters, founding year, leaders or industries of a company, the current view's `fact.*` kinds, put together from the findings of the sources that state them.
- **Post**: a blog item from a company's feeds (`posts.feed`) or a Hacker News story that links to its site (`posts.hn`).
- **Research brief**: a model's cited description of a company, written with its own web search and the pages willy read, or from those pages alone when the model cannot search, in fixed sections with up to 20 numbered sources; stored as a `research.brief` finding; the Research refresh pipeline re-researches briefs older than 30 days when its schedule is on (seeded off) or when run by hand.
- **Trait**: a typed answer read from a research brief, each with the source it rests on; stored as a `research.traits` finding.
- **Security finding**: a passive observation of a company's security posture (response headers, TLS, email authentication, DNSSEC, security.txt, end-of-life software), context for rules and fits, never a vulnerability report.
- **Status page history**: a company's published incident record from its public status page, counted over 30 and 90 days, read by the `enrich.status` tool.
- **End-of-life cycle**: the release line of a detected product version (nginx `1.24` for `1.24.0`) that endoflife.date marks supported or end-of-life.

## Assessment

- **Service**: something you sell: a name, a pitch, target signals and disqualifiers. A service is a description that fit nodes read; it has no rules.
- **Unactivated service**: a service that was never activated; every field can change and it can be deleted.
- **Activated service**: a service that has been active at least once; its name, pitch, target signals and disqualifiers are frozen and it can only be deactivated.
- **Rule**: a node that checks a condition on a company, worth points or disqualifying it, for one service or for all; its hit is the node's outcome, not a finding.
- **Fit**: a node that asks a model to judge one service against one company: a rationale, disqualifiers and a rating per target signal, each citing the findings it read, and a 0 to 100 score computed from the ratings.
- **Rating**: how well a fit's evidence supports one target signal of the service: `none`, `weak`, `partial` or `strong` (0 to 3 points). The fit score is the points as a share of all strong; a service without target signals keeps the model's own score.
- **Rank**: the node that combines a service's fit score and rule points, by weights, into one 0 to 100 score, or a disqualification.
- **Readiness**: a company's score for one service as a run wrote it, with the fit and the rule hits it came from; rows are only added, and the latest row per active service is what the board, the lead page, the assistant and the export show.
- **Fitting**: a `new` lead below the cutoff; the Older list's fitting filter shows it.
- **Cutoff**: the score a new lead needs to be Ready; a filter of the Ready board, its export and the assistant's `get_ready_leads` (default 50).
- **Lead score**: the number the Ready board orders by: a lead's best readiness score over its active services, not counting disqualified ones; a lead with none sorts last.

## Offer

- **Offer**: what you sell and to whom: the page that holds your services.
- **Who we are**: the team's free-text description of itself that drafts draw on.
- **Customer profile**: a kind of buyer: company size, regions and stage, the roles to contact, their titles, pains and triggers; linked to the services it buys.

## Drafts

- **Draft**: outreach text for one contact about one service, in email and LinkedIn channels; every save is a new version with its author and via.
- **Draft slot**: a lead × contact role × service; it holds a draft's versions, one current.
- **Outdated draft**: a current version written before a change to Who we are, its profiles, or its contact (edited or hidden); information, never a block.

## Insights

- **Cohort**: the leads whose first move to `new` falls in the chosen period, followed to today: a lead found this quarter and won yesterday counts this quarter.
- **Reached**: a lead reached a step of `ready`, `contacted`, `replied`, `talking`, `won` when it was ever moved to that step or a later one, so skipped steps count and a move back keeps them; contact steps count only since its latest re-qualify. A reached `won` counts toward the steps before it; the won count itself, `lost` and `cold` follow the lead's current status.
- **Time to close**: the median days from a lead's first contact since its latest re-qualify to its latest move into its current `won` or `lost`, left out for a lead moved to `won` or `lost` with no contact since its latest re-qualify (it still counts as won or lost); shown with the number of leads it was taken over.
- **Too few to tell**: a row, rate or median whose base is under 10 leads; shown greyed and tagged, since it says little either way.

## Workers

- **Worker**: a process that claims jobs, runs them and reports the outcome. It is a generic harness: it offers connectors and tools and knows nothing of willy's pipelines. Workers are interchangeable and may come and go.
- **Job**: one unit of work in the queue, with a type, a payload, a priority and the capabilities it requires.
- **Worker token**: the secret a worker authenticates with, made in Settings, Worker tokens. One token may serve several workers.
- **Session**: one running worker process as the server knows it: its instance name, build, lanes and capabilities. Heartbeats keep it and its leases alive.
- **Capability**: something a worker offers: a tool, `tool:<name>`, or a model, `llm:<provider>:<model>`, with `:search` on a model that searches the web (providers: ollama, openai, deepseek, gemini, anthropic). A job is claimed only by a session that offers every capability it requires; a step that lists connectors as alternatives takes the first one the claim offers.
- **Connector**: a model a worker can run, offered as an `llm:` capability; an `llm` or `fit` node lists its connectors in order of preference.
- **Tool**: a named call with an input schema that a worker offers as a `tool:` capability: it returns findings (a source, enrichment, search, a posts feed), and may act outside willy (a side effect).
- **HTTP tool**: a tool defined in the app as one HTTP request, offered only by workers whose operator opts in; secrets are named in the definition and read from the worker's environment.
- **Lane**: a group of capabilities with its own concurrency limit on a worker: deterministic, local LLM, remote LLM, keyed API (`metered_api`).
- **Lease**: a session's hold on a claimed job; it expires unless heartbeats extend it, and the job then returns to the queue (a side-effect step fails instead).
- **Side-effect step**: a step whose tool acts outside willy, as the session that claims it declares; it is never retried, so a failure stops its run.
- **Outcome unknown**: how a side-effect step ends when willy cannot tell whether its action happened: its lease expired or its worker released it.
- **Issue**: a problem willy recorded for you to look at, shown under System.

## Agents

- **Lead brief**: a lead's card as the board shows it, for an agent.
- **Lead context**: what an agent needs to work on a lead in one read: the company, its contacts and its drafted slots.
- **MCP token**: a personal secret an assistant connects to willy's MCP with; it acts as you, and its name shows as the via on what it saves.

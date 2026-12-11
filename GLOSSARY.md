# Glossary

The words willy uses, with one meaning each. When code, docs or a conversation use one of these words, it means what is written here.

## Leads

- **Company**: an organisation willy knows of, identified by its domain.
- **Source**: a place willy finds companies (a job board, a launch list, a hiring thread), read by a source pipeline; the Manual source is a person adding companies by hand.
- **Found by**: the pipelines that found a company, each with where and when it first found it; a card and the lead page show it as "Found in", and Ready can be filtered by it.
- **Lead**: a company you might sell to, with a status, a score and a history.
- **Tender**: a public contract notice; its buyer and its winners become leads, each carrying the notice as a tender signal.
- **Lead status**: where a lead stands: `new`, `ready`, `contacted`, `replied`, `talking`, `won`, `lost`, `cold`, `disqualified`, `do_not_contact`.
- **Prospect**: a lead nobody has contacted yet and that is not ruled out: status `new`, `ready` or `cold`, without having been `contacted` since it was last re-qualified (or ever, when it never was). willy assesses only prospects; `cold` is yours to set and to lift.
- **Re-qualify**: your reset of a lead to a prospect: it goes back to `new`, its earlier contact no longer counts, and it is assessed again; its history and old fits are kept. Moving a lead that is not a prospect back to `ready` is the same reset, landing in `ready`.
- **Ready**: a lead a person moved to `ready`, or a `new` lead whose best readiness score for an active service is at or above the cutoff; the board lists them best score first, and willy never moves a lead's status.
- **Transition**: one change of a lead's status, recorded with who made it, when, and for `contacted` and `won` which services.
- **Live update**: a changed object pushed to open, visible tabs; a tab that is not live refreshes when it regains focus.
- **Entry**: something logged on a lead by a team member, optionally with attachments.
- **Contact**: a person at a company: name, title, roles, email and the URLs where they were found.
- **Contact role**: the kind of person a draft is for: founder, executive, technical, sales, product, other.
- **Proposed addressee**: the contact willy suggests for a role and service; any contact may be chosen.

## Assessment

- **Service**: something you sell: a name, a pitch, target signals, disqualifiers, rules, an LLM threshold and a priority weight.
- **Unactivated service**: a service that was never activated; every field can change and it can be deleted.
- **Activated service**: a service that has been active at least once; its name, pitch, target signals and disqualifiers are frozen and it can only be deactivated.
- **Signal**: one observed fact about a company, with where it was seen and how strong it is (a DNS record, a technology, a job post, a page).
- **Security signal**: a passive observation of a company's security posture (response headers, TLS, email authentication, DNSSEC, security.txt, end-of-life software), context for rules and fits, never a vulnerability finding.
- **Status page history**: a company's published incident record from its public status page, counted over 30 and 90 days, read at enrichment.
- **End-of-life cycle**: the release line of a detected product version (nginx `1.24` for `1.24.0`) that endoflife.date marks supported or end-of-life.
- **Cloud host**: the hyperscaler region an apex or www address sits in, from the provider's published ranges.
- **Industry tag**: one of at most three industries a company is matched to by meaning, from its keywords.
- **Industry anchor**: an entry of the team's industry vocabulary: a label and a short description that tags are matched against.
- **Enrichment**: the jobs that collect a company's signals after a source finds it.
- **Rule**: a condition a pipeline checks on a company for one service, worth points or disqualifying the lead for that service.
- **Rank**: the pipeline step that combines a service's fit score and rule points, by weights, into one 0 to 100 score, or a disqualification.
- **Readiness**: a company's score for one service as a pipeline run wrote it, with the fit and the rule hits it came from; the latest row per active service is what the board, the lead page, the assistant and the export show.
- **Rule score**: the points a company's signals earn against one service's rules. Reaching the service's LLM threshold makes the company due a fit.
- **Re-evaluation**: recomputing a company's derived state — merged facts and posts, rule results, score, rank and status — in one pass after anything about it changed; many changes before a pass cost one pass.
- **Rule miss**: a rule that did not match, kept with the reason, shown in a lead's evidence.
- **Fit**: an LLM judgement of one service against one company: a rationale, disqualifiers and a rating per target signal, each citing its sources, and a 0 to 100 score computed from the ratings.
- **Fit snapshot**: everything a fit was made from, stored with it and never changed: the dossier sent to the model, the service and rule result as they were when it was queued, the exact prompt and model, the research brief it read or why it read none, and why the fit was made.
- **Fit trigger**: why a fit was made: the first for a service, changed evidence, a service you activated, rules you changed, your re-qualify, a new prompt, a prospect refresh, or a flag.
- **Rating**: how well a fit's evidence supports one target signal of the service: `none`, `weak`, `partial` or `strong` (0 to 3 points). The fit score is the points as a share of all strong; a service without target signals keeps the model's own score.
- **Cutoff**: the score a new lead needs to be Ready; a filter of the Ready board, its export and the assistant's `get_ready_leads` (default 50).
- **Lead score**: the number the Ready board orders by: a lead's best readiness score over its active services, not counting disqualified ones; a lead with none sorts last.
- **Flow**: the steps that collect one kind of evidence about a company (facts, posts) and the merge that turns their results into signals.
- **Prospect refresh**: the command (`bun run prospects:refresh`) that queues chosen flows again for the best prospects, below new companies' work: signals, a new facts run, fresh fits (with `--version <v>`, only those made with another prompt version; the old fit stays current until the new one replaces it), a first run for companies enriched before runs existed, and contacts from leader facts.
- **Fact**: team size, headquarters or founding year of a company, stored as a signal with its source.
- **Fit model**: the model (Ollama, Gemini, DeepSeek, Anthropic or an OpenAI-compatible one) that fits run on, with an optional guidance fragment added to the fit prompt (Settings, Ranking and LLM; `qwen3:32b` on Ollama by default).
- **Facts model**: the model (Ollama, Gemini, DeepSeek, Anthropic or an OpenAI-compatible one) that reads a company's own pages, and its web search pages when a worker offers web search, for facts; a fact it gives is kept only when its quote is found in the page it cites (Settings, Ranking and LLM; when none is saved, the Fit model while that is an Ollama model, else the default Ollama model; saving a Fit model off Ollama keeps the facts model it had).
- **Research model**: the optional model, offered by a worker with web search, chosen in Settings, Ranking and LLM; none by default.
- **Traits model**: the model that reads a research brief into traits (Settings, Ranking and LLM); unset means the Research model, and clearing the Research model clears it.
- **Post**: something the company or one of its leaders published in the last 12 months, or within the post retention when shorter (a blog item from the site's feeds), stored as a signal with its author's role: a known leader's role (`team` for a leader without one), `company` for an unsigned item on a company feed, else `unknown`.
- **Post retention**: a post is deleted `postRetentionDays` (default 365) after it was published, or observed when it has no date, with its first-seen row, flag, fit citation, stored items and posts search pages; old step jobs keep their row but lose their payload and result.
- **Research brief**: a model's cited description of a company, written with its own web search, in fixed sections with up to 20 numbered sources (`w1`…); the latest one is current for 30 days. A prospect is researched once its facts settle, before its fits, unless every active service already disqualifies it on rules that read no trait.
- **Trait**: a typed answer read from a research brief, from a fixed menu, each with the sources it rests on; rules can test it.
- **Not researched**: the tag on a lead whose latest fit was made while research was waiting, failed or skipped; a lead fitted with research off does not carry it.
- **Web citation**: a fit's citation of a research brief's source (`w1`…), kept with its URL, title, cited sentence and when the brief was researched; it always holds and has no "wrong?".
- **Search page**: a web search result about a company (title, snippet, text, score) stored beside its site pages as evidence; never a page on the company's own site.

## Offer

- **Offer**: what you sell and to whom: the page that holds your services.
- **Who we are**: the team's free-text description of itself that drafts draw on.
- **Customer profile**: a kind of buyer: company size, regions and stage, the roles to contact, their titles, pains and triggers; linked to the services it buys.

## Drafts

- **Draft**: outreach text for one contact about one service, in email and LinkedIn channels; every save is a new version with its author and via.
- **Draft slot**: a lead × contact role × service; it holds a draft's versions, one current.
- **Passing service**: an active service whose latest readiness for a lead is not disqualified and is at or above the cutoff.
- **Suggested slot**: a role with a visible contact × a passing service of a prospect, with its proposed addressee.
- **Outdated draft**: a current version written before a newer fit, a change to Who we are, its profiles, or its contact (edited or hidden); information, never a block.

## Insights

- **Cohort**: the leads whose entry event (for Found by, their first sighting) falls in the chosen period, followed to today: a lead found this quarter and won yesterday counts this quarter.
- **Reached**: a lead reached a step of `ready`, `contacted`, `replied`, `talking`, `won` when it was ever moved to that step or a later one, so skipped steps count and a move back keeps them; contact steps count only since its latest re-qualify. A reached `won` counts toward the steps before it; the won count itself, `lost` and `cold` follow the lead's current status.
- **Time to close**: the median days from a lead's first contact since its latest re-qualify to its latest move into its current `won` or `lost`, left out for a lead moved to `won` or `lost` with no contact since its latest re-qualify (it still counts as won or lost); shown with the number of leads it was taken over.
- **Signal feature**: one observed fact about a company that Signals compares replies and wins by, such as `hosting:aws`, `team:11-50` or `post:founder`; a contacted lead has it when its evidence was first seen by its latest contact (a team size, headquarters or leader when any value of that kind was), and it never carries a person's name.
- **Too few to tell**: a row, rate or median whose base is under 10 leads; shown greyed and tagged, since it says little either way.

## Pipelines

- **Approval**: a pipeline node that holds its run until a person approves or rejects its question, on the Approvals page or through the assistant; the run then goes on along the `approved` or `rejected` path.
- **Broadcast**: a message a pipeline's `broadcast` node publishes for programs outside willy once its run's work commits, best effort: a consumer that is not connected misses it.
- **Held**: the state of an approval node waiting for a decision; its run reads `waiting`, "waiting for a person", and keeps its company's one active run of that pipeline until decided or stopped.
- **Intake**: the pipeline node that picks existing companies by a filter (findings, age, last emission, a condition) and emits them to the pipelines subscribed to it; Research refresh and Refit use it.
- **Run**: one pass of a pipeline version over a company, or over no company when it finds companies or picks them; a pipeline has at most one active run per company, and one without a company.

## Workers

- **Job**: one unit of work in the queue, with a type, a payload, a priority and the capabilities it requires.
- **Step**: a job that does one thing for a flow (one search, one model call, one lookup); the server decides what follows.
- **Worker**: a process that claims jobs, runs them and reports the outcome. Workers are interchangeable and may come and go.
- **Worker token**: the secret a worker authenticates with. One token may serve several workers.
- **Session**: one running worker process as the server knows it: its instance name, build, lanes and capabilities. Heartbeats keep it and its leases alive.
- **Capability**: something a worker can do (`tool:httpx`, `net`, `cred:github`, `llm:ollama:<model>`, `llm:deepseek:<model>`, `llm:anthropic:<model>`, `llm:openai:<model>`). A job is claimed only by a session that declares every capability it requires; a step that lists connectors as alternatives takes the first one the claim offers, and the lane that wants it leases it.
- **Lane**: a group of capabilities with its own concurrency limit on a worker: deterministic local, local LLM, remote LLM, metered API.
- **Lease**: a session's hold on a claimed job; it expires unless heartbeats extend it, and the job then returns to the queue (a side-effect step fails instead).
- **Side-effect step**: a step whose tool acts outside willy, as the session that claims it declares; it is never retried, so a failure stops its run.
- **Outcome unknown**: how a side-effect step ends when willy cannot tell whether its action happened: its lease expired or its worker released it.
- **Issue**: a problem willy recorded for you to look at, shown under System.

## Agents

- **Lead brief**: a lead's card as the board shows it, for an agent.
- **Lead context**: everything an agent needs to work on a lead in one read: facts, signals, contacts, ranked services, latest fits, suggested slots with their drafts.
- **MCP token**: a personal secret an assistant connects to willy's MCP with; it acts as you, and its name shows as the via on what it saves.

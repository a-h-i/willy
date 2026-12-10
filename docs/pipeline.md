# Pipeline

How companies come into willy and what it keeps about them. Words are defined in the [glossary](../GLOSSARY.md).

The discovery, enrichment, facts, research, fit and ranking pipeline is being rebuilt. Today a company comes in through the
[Manual source](#manual-source) and becomes a lead in `new`; the team moves it through the board, keeps its contacts and
writes its drafts by hand or with their assistant. Other sources keep their settings but do not run, and workers lease only
`ping` jobs.

## Manual source

The Manual source is always there and always on: it is never deleted, has no switch or Run now, and never runs on a schedule. Open its row in Settings, Sources for its weight, Add company, Add many and Recent adds.

- Add company takes one domain, normalised like any source's (a URL such as `https://www.example.com/about` becomes `example.com`).
- It skips the source filters but not the domain blocklist.
- It refuses a domain willy already has, saying which source found it and when, with a link to its lead.
- Add many takes up to 500 domains or URLs at once: pasted one per line or separated by commas, spaces or semicolons, or read from a `.txt` or `.csv` file. From a CSV it takes the column with the most domains or URLs below the first row (the first such column on a tie), else the first column. More than 500 entries, or an entry longer than 2048 characters, is refused.
- Each entry of Add many is normalised and checked like a single add; entries that name the same domain count once. Before sending, it previews how many entries are valid and which are invalid and why. After, it lists each entry's outcome: added, already found (with the source, the date and a link to its lead), on the blocklist, or invalid. One refused entry never stops the rest.
- Recent adds lists each add, single or from Add many, with who made it and the outcome. An invalid entry is never recorded.

## Other sources

Settings, Sources keeps the seeded sources (YC, Hacker News, the tender sources and the seeded lists) and the list sources
you add, with their filters and settings. They are being rebuilt with the pipeline and do not run.

## Contacts

A contact is a person at a company. willy keeps them per lead, and the people on the team and their assistants add and edit them (see [Contacts](dashboard.md#contacts)).

- A save without a contact id is matched to a contact by name, ignoring case, diacritics and extra spaces, and by any spelling a contact has had, so a rename does not make the old name a new person.
- A new person needs at least one http(s) URL unless someone knows them personally. URLs are stored in one spelling: no `www.`, fragment, trailing slash or `utm_*` parameters.
- A contact keeps at most 20 URLs. A new source of a URL it already has adds a badge to it.
- A draft is marked outdated when its contact was edited or hidden since the draft was written.

## Services

- A service is unactivated until you first activate it. An unactivated service is fully editable and can be deleted.
- Activating asks for confirmation and freezes its name, pitch, target signals and disqualifiers. An activated service can then only be deactivated; Duplicate on its Details tab opens a new unactivated service prefilled from it.
- A service import is refused when it would change a frozen field. Rules and thresholds in an older export are ignored.

## Engine

A pipeline is a graph of nodes joined by edges from an out port to an in port, saved as numbered versions. A run takes one version over one company and keeps that version to its end, so a later save never changes a run in flight. A `branch` node sends the run down its `true` or `false` port by a condition over the company's current findings (`view`, by kind) and the findings of the nodes before it (`results`, by node id). A condition that reads a kind with no finding stops the run at the branch; guard it with `has(view.x)` or `"x" in view`.

| Route                                    | Does                                                                                                                             |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET /pipelines`                         | Every pipeline with its latest version.                                                                                          |
| `POST /pipelines` `{ name, doc }`        | Creates a pipeline at version 1.                                                                                                 |
| `GET /pipelines/{id}`                    | The latest graph and the version list; 404 for an unknown pipeline.                                                              |
| `PUT /pipelines/{id}` `{ name, doc }`    | Saves a new version; 404 for an unknown pipeline.                                                                                |
| `POST /pipelines/{id}/runs` `{ entity }` | Starts a run on a company: 201 `{ runId }`, 409 `active_run` while one is running on it, 404 for an unknown pipeline or company. |

A save is refused with `{ error: "invalid_request", issues }`, each issue under `doc`, for an unknown node type, a bad node config (a branch condition that is not true or false, or one that uses `matches()` or a list macro (`map`, `filter`, `all`, `exists`, `exists_one`) inside another), an edge to a missing node or port, a duplicate edge or node id, or a cycle.

`GET /entities/company/{id}/runs` lists the company's runs, newest first, with each node's state, out ports, timings, error and evidence count. A running run reads `waiting` while a queued step's job needs capabilities that no single live worker session offers in full (the node's `waitReason` names it), `queued` while all its jobs wait for a worker that is there, and `running` otherwise. 404 for an unknown company; any entity type but `company` is 400.

`GET /entities/company/{id}/view` returns the company's current finding of each kind: a person's finding first, then the most recently seen, never a flagged one. `POST /entities/company/{id}/evidence` `{ kind, value, source: { url, quote? } }` stores a person's finding under the signed-in user (201 `{ evidenceId }`); a kind that is not lower-case dotted segments or a source without an http(s) URL is refused with issues under `kind` or `source.url`. `PUT` and `DELETE /evidence/{id}/flag` flag or unflag a finding (204; 404 for unknown evidence); a flagged finding drops out of the view.

`GET /pipelines/{id}/counts` returns, for each version, node and stored node state, how many of its runs are there (404 for an unknown pipeline).

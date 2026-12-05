# Dashboard

## Pages

| Page         | What it shows                                                                                                                                                                                               |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Leads**    | The work list: the leads ready to contact in rank order, a board of the leads in progress, and closed leads in the Older list below it                                                                      |
| **Lead**     | One lead's evidence, signals, fit and links, its history of moves and the actions that apply, and its log of entries                                                                                        |
| **System**   | The backlog of work by pipeline with an estimate of the time left, the issues willy and its workers raised (open and resolved) and the workers                                                              |
| **Insights** | For a period, how leads from each source, each pitched service and each signal went on: replies, talks, wins and how fast they closed                                                                       |
| **Offer**    | Your Services and their rules: unactivated services, activated services, and a Show inactive switch for deactivated ones                                                                                    |
| **Settings** | Sources (including the always-present Manual source), Ranking and LLM, Account and team, and Worker tokens (create a token for a worker here, revoke it, and pass it to the worker as `WILLY_WORKER_TOKEN`) |

Settings, Ranking and LLM has one select per task over every model a connected worker offers, labelled model and provider. The Research model has None, and the Traits model has "Same as research". None for the Research model turns research off, which also stops traits and clears the Traits model; "Same as research" runs traits on the Research model, and choosing a Traits model while research is off is refused. Research lists only models offered with web search (DeepSeek's `deepseek-flash`, Anthropic's `claude-opus-5-5` and `claude-sonnet-5-5`). Each section states its rule beside its select: the Fit model takes any offered model with no None, the Facts model takes any offered model with no None and reads the site's pages, and willy's web search results when a worker offers web search, Research lists only searching models, and the Traits model reads "Same as research" when unset and is shown as None and disabled while research is off. A saved model no worker offers stays selected, marked "not offered right now".

A Ready row, a board card and a fit card show a Not researched tag when the fit was made while research was waiting, failed or skipped; with research off none carries it. A fit's web citations open on the Lead page to the cited text and the source.

On the Leads page, move a lead between states by dragging it or from its menu. A move can be undone from its toast for a few seconds; do not contact asks to confirm and cannot be undone.

## Offer

The Offer page holds Who we are, Services and Customer profiles, in that order. Drafts draw on all three, and the ranking uses the services ([Services and rules](pipeline.md#qualify--rank)). Leaving the page with unsaved edits asks first.

### Who we are

A text of up to 4,000 characters describing your team, with a live count and a line saying who last changed it. Save writes it; a change makes the drafts that used the old text outdated.

### Services

Add service opens a form; Duplicate, on the Details tab of an activated service, opens it prefilled from that service. Each service row has two tabs.

- **Details** holds the name, slug, pitch, price notes, target signals, disqualifiers and priority weight. Edit, then Save.
- **Rules** holds the threshold and the rules, read-only until Edit. Each rule's Effect is points, disqualify or "Lower rank ×" with a factor above 0 and below 1 (step 0.05), shown as "rank ×0.8" in the rule's match lines. Add rule, Insert example signal rule and Insert example fact rule add a rule; How rules work explains the expression language, the fields a rule can read and the industry keys.
- **Activate** asks for confirmation, then freezes the name, slug, pitch, target signals and disqualifiers and queues fits for the leads that pass. Deactivate stops new rule checks and fits for the service, and the leads it touched are evaluated again without it. Delete removes a service that was never activated, with its rules and fits. Show inactive lists the deactivated services.

Rule preview and re-qualify sit in the Rules tab under "Test the rules against a company".

- **Test against company:** find a company, choose it and test. It scores that company against the rules as edited, saved or not, and shows the score against the threshold, whether it passes or is disqualified, and the points each matching rule gave, or its rank factor. Nothing is saved.
- **Re-qualify affected leads** queues fresh fits with the saved rules; it is disabled while the rules have unsaved edits. It reports how many were queued and how many are already being qualified or waiting for facts.

Import and Export move all services as one JSON file (`willy-services.json`). Import adds services that are new and updates the ones with a known slug. A file that is not valid JSON or has an invalid rule is refused with the problems listed, and a file that would change a frozen field of an activated service is refused naming it. The same bundle is `GET /services/export` and `POST /services/import` for a signed-in user.

### Customer profiles

A profile describes who buys: size range, regions, stages, industries, the roles to contact, titles, pains, triggers and the services it applies to. Add profile creates one; a profile's row shows its name, services and a short facts line (the region count when there are more than three), and expands into its whole form in place, with Save, Discard and Delete. A profile's roles and services shape the suggested addressees ([Addressees](pipeline.md#addressees)).

### Changed since

The forms save against the version they loaded. When a teammate or an assistant saved the same Who we are, service or profile meanwhile, the save is refused with "Changed by `<name>` at `<time>` via `<via>`" and a Reload button. Reload brings in the new version and keeps your own edits on top; save again to apply them.

## Insights

Pick a period (last 30 days, last 90 days, last 12 months or all time; 90 days by default). Each table follows the leads that entered in that period up to now. A row with fewer than 10 leads in its base is greyed: too few to tell.

- **Sources** has one row per source that found a lead in the period. A lead counts toward every source that found it, so rows do not add up. The columns are admitted (leads first seen), then ready, contacted, in talks and won, each with a bar of its share of admitted and the percentage from the step before. "To ready" is the median time from admitted to first ready; "to close" is the median time from first contact to won or lost, with the number of closed leads it covers.
- **Services** has one row per service pitched, won or made ready in the period. A lead counts toward every service pitched at its latest contact, so rows do not add up. The columns are ready (leads that became ready in the period), contacted, replied (with the rate), talking, won, lost, win rate (won over contacted), time to close, and wins by fit score band (under 60, 60 to 79, 80 and up) as won over contacted. "Unlisted service" holds wins where the client bought something willy does not list.
- **Signals** shows, for contacted leads, which signals they had when contacted, for all services or one chosen in Service. For each signal it shows the leads with it, their reply rate and win rate, and the difference in percentage points against contacted leads without it. It is a correlation, not a cause. Signals with too few leads on either side are hidden behind "Show n with too few to tell", and evidence willy has since dropped no longer counts.

Read it to see where to spend effort: a source with many admitted and few ready needs its filters or limits tuned (Settings, Sources); a service that gets few replies needs a new pitch (activated services are duplicated, not edited, see [Services](#services)); a signal with a high reply rate is worth adding to a service's target signals or rules.

## System

The page has four sections, top to bottom. It updates by itself while a background worker runs ([Background worker](operating.md#background-worker)).

- **Queue** counts the jobs at each stage (Ingest, Enrich, Fit), grouped by source, signal or service (Enrich includes Research and Traits): how many are waiting, how many are running and, per stage, how long the oldest has waited. A stage with nothing queued says so. The header gives the number of leads ready to review, and the line below the table the companies waiting to be re-evaluated, with the oldest wait. A count that grows while "running" stays at 0 means no worker can run that work: look at Workers for one that offers it ([Worker tools](operating.md#worker-tools), [Ollama](operating.md#ollama)).
- **Backlog** has one card per source run in flight, with four stages: admitted (the run's total), enriched (companies with their signals complete, with how many are still in progress), fitted (companies judged so far) and leads (ready, out of those fitted). Enriched and fitted show "done / admitted" with a progress bar against the admitted total. The estimate of the time left reads "waiting for a worker" when no worker can take the run's next step, and "waiting for the next sweep" when the work is done but the leads have not moved yet. "Nothing in flight" shows the number of companies still in new.
- **Issues** lists the warnings and errors willy and its workers raised, grouped by cause. Each shows its level, title, source and kind, how many events it covers and when it was first and last seen. Details opens an issue to show its last message and its details (such as the job and worker). Open issues come first; Resolve moves one to Resolved, open or closed. An issue that happens again reopens, an open issue quiet for 14 days resolves itself, and a resolved one is deleted after 30 days. Fix the cause named in the title, then resolve it; if it comes back, it was not fixed.
- **Workers** lists the workers that pull jobs, active ones first, with the number of live sessions or when each was last seen. Open one to see each session's build, protocol version, start, last heartbeat, running jobs, lanes with their limits and capabilities, and the base prompts it uses. A worker with no live session is inactive: start it again (`bun run worker`), or check its token under Settings, Worker tokens. Revoke ends a worker's sessions at once and cannot be undone; create a new token for it instead ([Worker sessions](operating.md#worker-sessions)).

## Lead lifecycle

- A company becomes a lead (`new`) when a source finds it.
- When a fit for one of your services reaches the ranking cutoff, willy moves it to `ready` and keeps the ready leads in rank order, so the best one is first.
- A lead below the cutoff, disqualified by the LLM or passing no service stays `new` with that reason. A `ready` lead that stops qualifying goes back to `new` with it.
- Once you move a lead yourself, willy stops moving it.

You take it from there:

- `contacted` (name the services you pitched), `replied`, `talking`, then `won`, `lost` or `cold`.
- `disqualified` and `do_not_contact` close a lead for your own reasons.
- Every move is recorded in the lead's history with who made it.

## Fit history

A lead's fit card keeps every fit of its service.

- Each fit stores what it was made from: the service as it was, the dossier the model saw, the rule result, the model and its options, the exact prompt, the prompt version and hash, and the builds of the worker and the API.
- Older and Newer step through the fits. The card shows "n of N" with the fit's date and why it was made. A past fit is read-only.
- A fit that was current when you contacted the lead is marked "current when contacted". A fit made before fit history reads "from before fit history". A service with rules and no fit yet says "No fits yet".
- Flagging a signal as wrong, or removing the flag, adds a fit with the new flag set (and, for a signal it cites, the lower or restored score). No fit is ever rewritten.
- While a fit is queued or running the page refreshes by itself, and a "New fit" chip appears when one lands while you are looking at an older fit.
- `bun run fits:check` reads every stored snapshot and lists the fits whose snapshot does not parse, with the first failing path. It connects with `DATABASE_URL` like the API, writes nothing and exits 1 when any fail.

The Lead page's Research panel sits under the fit evaluation. It shows the current brief with the model, the date and when it expires, its numbered sources as links (`w1`, `w2`, and so on, only http and https) and one row per trait with its answer, the reason and the sources it rests on. The brief and the source titles come from the web and are shown as plain text. A lead that is waiting for research, whose research failed or that was skipped shows one line saying so instead; with research off there is no panel.

### Contacts

The Lead page's Contacts card shows the lead's visible contacts one sheet at a time, with Previous and Next and a count. Proposed addressees come first, in slot order (see [Addressees](pipeline.md#addressees)), then the rest by name. A sheet shows the name, title, role chips, the email with whether it was added by hand or by an assistant, the customer profiles the person matches, and their URLs.

- **Add contact** takes a name, title, email, roles and URLs (one per line). A contact needs at least one URL, or "I know this person" ticked. A name already in use is refused; a hidden name must be unhidden first.
- **Edit** changes the name, title, email, roles and "I know this person"; URLs are added and removed on the sheet (Add URL, Remove). A title, roles or email you set is kept when contacts are next merged ([Merging](pipeline.md#merging)).
- **URLs** each show a badge per source with its date: "leader fact", a user's name or an assistant token's name. A URL you or an assistant added counts as verified; one found by willy shows "unverified" until you press Mark verified. Remove takes a URL off the contact for good. LinkedIn and X links are shown but marked "not scraped"; willy never fetches them.
- **Hide** asks to confirm and takes the person off the card. Hidden people appear under "Hidden (n)" with Unhide. Neither willy's merge nor an assistant re-adds a hidden person.
- **Find people** links to a LinkedIn people search for the company while no contact has a LinkedIn URL.
- Editing or hiding a contact marks the drafts addressed to them outdated.
- The export lists visible contacts only, with their emails (see [Export](#export)).

### Drafts

The Lead page's Drafts card holds the outreach for the lead, one slot per role and service ([Addressees](pipeline.md#addressees)). Your assistant writes drafts over MCP ([Drafting with your assistant](assistant.md)); you can also write one here.

- **Slots** are listed by service, best fit first, each as a role and its proposed addressee with a state: Missing (nothing written), Current, or Outdated. Slots that were written but are no longer suggested come last as "No longer suggested".
- **Versions:** every save, by you or an assistant, is a new version of its slot and none is overwritten. The newest is the current version. Older and Newer step through them; each shows its author, the token it came through, the addressee, and the fit it was written against.
- **Outdated:** the current version lists why it is out of date: a newer fit, Who we are or a matching profile changed, or the contact changed or was hidden. Saving a new version clears it.
- **Write** and **Edit** open a form with the addressee, email subject and body, LinkedIn note and LinkedIn follow-up. Save draft stores it as a new version; Edit starts from the current version.
- **Sending:** willy does not send. The Email, LinkedIn note and LinkedIn follow-up tabs show each channel's text with its length and a Copy button (Copy subject and Copy body for email). An empty slot offers a one-line prompt to hand to your assistant.

## Export

Export on the Ready column downloads the ready leads the column shows, with its search and filters applied and no page limit, as one `.xlsx` workbook named for the time of the export.

- The workbook shows what the board and the Lead page show at the moment of export, in the latest state only: each lead's rank, score and top fit are the board's, facts use the Lead page's values, and a fitted service's rule columns come from its fit.
- Hidden contacts and removed contact URLs are left out. A draft whose addressee is hidden keeps its row with the addressee blank.
- The About sheet comes first: the export time, who exported it, the filters and the lead count, then every sheet and column with its meaning.
- Leads holds one row per lead with its `rank`. Offer and Offer terms describe your services and join to the other sheets by `service_slug`.
- Fits, Rules, Facts, Fact sources, Signals, Contacts, Drafts, Notes, Evidence, Research, Traits and the smaller sheets hold one row per item and join to Leads by `lead_id`. A draft's outdated reasons join to Drafts by `draft_id`; Signal fields join to Signals by `signal_key` with `step`, since two steps can find the same key.
- Research holds each researched lead's brief, with when it was researched, the model and the number of sources it cites; Traits holds one row per trait read from the brief, with the URLs it rests on. A fit's web citations are Evidence rows marked `web`.
- No cell holds JSON, and list items, such as a job post's keywords, are rows of their own. The one exception is a contact's `role_kinds`, a comma-joined list of role names from a fixed set.
- The workbook holds links and short excerpts, not full page text. Times are ISO 8601 in UTC. Text past Excel's 32,767-character cell limit ends with `… [truncated]`, and characters XML forbids are removed.
- There is no cap on leads, and the button reads Exporting… meanwhile. A sheet that would pass Excel's 1,048,576 rows is refused with a 422 naming the sheet; that and any other failure show as a message under the Ready heading.

The same export is `GET /leads/ready/export` with the board's `q`, `services` and `sources` filters, for a signed-in user.

## Entries and attachments

The quick-entry bar on a lead writes an entry to its log.

- An entry is a note of up to 10,000 characters and up to 20 attachments, each up to 50 MiB.
- Entries carry their author and time. Any signed-in user can delete any entry, and deleting an entry deletes its attachments.
- Attachments go to a private bucket: the browser uploads straight to the object store, and opening one uses a short-lived download link. Without object storage, entries stay text-only (see [Object storage](operating.md#object-storage)).
- Attachments that lose their entry, uploads never attached to an entry (after 24 hours) and objects the store could not delete are removed by a background sweep, which retries until the store accepts the delete.

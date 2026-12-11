# Dashboard

## Pages

| Page          | What it shows                                                                                                                                                                                                                                                                                                                                                                 |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Leads**     | The work list: the leads ready to contact, best score first, a board of the leads in progress, and closed leads in the Older list below it; each card says which pipeline found the lead ("Found in"), and the Ready column can be filtered by it                                                                                                                             |
| **Lead**      | One lead's details (including the pipelines that found it), its facts, contacts, drafts, its history of moves and the actions that apply, its log of entries, its Fit evaluation and the pipeline runs on its company                                                                                                                                                         |
| **Pipelines** | Each pipeline with its version and how many of its runs are in flight and waiting; open one to see how many runs sit in each state at each node and the runs behind each count                                                                                                                                                                                                |
| **Approvals** | The pipeline approvals waiting for a person's decision, oldest first, with Approve and Reject                                                                                                                                                                                                                                                                                 |
| **System**    | The queue, the issues willy and its workers raised (open and resolved) and the workers                                                                                                                                                                                                                                                                                        |
| **Insights**  | For a period, how leads found by each pipeline and each pitched service went on: moved to Ready, replies, talks, wins and how fast they closed                                                                                                                                                                                                                                |
| **Offer**     | Who we are, your Services (unactivated, activated, and a Show inactive switch for deactivated ones) and Customer profiles                                                                                                                                                                                                                                                     |
| **Settings**  | Add companies (by hand, through the Manual pipeline, and the domain blocklist), Leads (days without activity before a lead is flagged probably cold), Account and team (your password, MCP tokens and teammates), Worker tokens (create a token for a worker here, revoke it, and pass it to the worker as `WILLY_WORKER_TOKEN`) and Tools (the HTTP tools a worker can call) |

On the Leads page, move a lead between states by dragging it or from its menu. A move can be undone from its toast for a few seconds; do not contact asks to confirm and cannot be undone.

## Settings tools

Settings, Tools lists the HTTP tools with each one's name, method, URL and description. Add tool opens a form, and each row has Edit and Delete (which asks first). The form takes the name (starting `http.`), description, method, URL, headers (one `Name: value` per line), a JSON body template (empty sends none), whether the tool has a side effect, and the input schema and finding map as JSON. It checks the definition as you type with the same rules as the API and shows each refusal under its field; a name another tool has is refused under Name. `{{input.<field>}}` and `{{secret.<NAME>}}` work in the URL (inputs only), headers and body. A secret's value is the worker's `WILLY_HTTP_SECRET_<NAME>`, and a worker offers these tools only with `WILLY_WORKER_HTTP_TOOLS=1`. See [HTTP tools](pipeline.md#http-tools).

## Pipelines

The Pipelines page lists each pipeline by name with its version, when it was saved, how many of its runs are in flight (running) and how many of those are waiting. Opening one shows its latest version, or the version in the address (`?version=2`). Under the name, each other version that still has runs in flight is a link to that version's page (`2 runs in flight on version 1`), and an older version's page links back to the latest:

- **Canvas** draws the version's graph: each node as a card with its type, its id and its non-zero counts (running, waiting, failed, queued, done, skipped), wired by its edges. Focusing or hovering a waiting count names what it waits for. Pan and zoom with the mouse or the controls; Tab moves between nodes.
- **Table** has a row per node in flow order: its id, its type and how many runs have it pending, queued, waiting, running, done, skipped or failed. A node a service's fit skips because the service is inactive counts as `skipped`. A node is `queued` when a worker could take its job, `waiting` when no live worker offers what it needs (the waiting cell names what is missing) and `running` while a worker holds its job. Nodes no run reached show zeros.
- A non-zero count, on the canvas or in the table, is a link: it lists the runs below that have that node in that state, and Clear filter lists them all again.
- **Runs** lists the pipeline's runs of that version, newest first, 20 at a time with Load more. Each run shows its company (a link to its lead; a run that finds companies has none), what started it, its state and why it waits or stopped, and opens like the lead page's [Pipeline runs](#pipeline-runs), with Stop while it is in flight.
- **Run now** is shown on a pipeline with a click trigger. When the click feeds a `source` or `intake` node it starts a run with no company; when it feeds any other node it opens a search over the companies and starts the run on the one you pick; a click into the `manual` node has no Run now (that click is Add companies). It says "Started" once the run starts, or "Already running" when one is active; after a pick, focus returns to Run now.

A run held at an [approval](#approvals) reads `waiting` with "waiting for a person", shows the approval's question, and Decide in Approvals opens Approvals showing only that approval, with Show all approvals to see the rest; on the canvas and in the table the held node counts as waiting.

The page updates by itself as runs advance and as workers connect and leave.

### The pipeline editor

Edit on a pipeline's page opens its latest version in the editor, and New pipeline on the Pipelines page opens an empty one. The editor edits a draft; nothing is saved until Save, and saving makes the next version (runs in flight finish on their version). The canvas opens showing the whole pipeline at up to full size; a pipeline that would need cards too small to read opens at a readable zoom from its start (left, then top), and the rest is a pan away. Opening or closing a node's settings keeps the zoom and pan, and moves only to keep the selected node in view.

- **Palette** lists the node types by group (Start, Find, Steps, Decide, Act) with a line of help each; click or press Enter to add one at the centre of the canvas (below any card already there) and select it; its required switches start off and its required free text empty. Below it, Tools workers offer lists every tool a worker has offered (its name and description, whether it is offered now or when it last was, and "side effect"); one click adds a Tool node with that tool. Models workers offer lists the models by their full name. Each says when no worker has offered one yet, and the palette says when that list cannot load.
- **Canvas** works like the read-only one, opens fitted to the pipeline but no further out than half size, and fits again when the settings open or close (and, in a new pipeline, when a node is added). You can drag a card to move it, drag from an out port to an in port to connect, use the arrow keys to move the selected, focused card, and press Delete or Backspace to remove the selected node or edge (neither does anything while focus is in the palette, the settings, the top bar, the Not fitted line or the conflict alert). A connection the pipeline's rules refuse (a loop, a duplicate, a start node's in port, a port the node lacks) is not made, and a line under the canvas says why while you drag.
- **Settings** of the selected node: its type, id, a form for its config, its connections and Remove node. Numbers, text, switches, choices and lists have their own controls; conditions, templates and tool inputs are CEL fields; a model list is ordered, added from the models workers offer; a service is chosen from the services; a Subscribe node's outputs pick a pipeline and one of its nodes that emits (a source, Manual, Intake or Output node); a weight shows at most four decimals. Nested settings such as an intake node's windows are nested forms. A few fields (readiness services, a rule's effect, an LLM node's output schema and finding map) are JSON, read when the field loses focus; JSON that does not parse is a problem and keeps Save from sending. Connections lists where each out port goes, with Remove, and Connect to… offers only the nodes the rules allow.
- **Not fitted** shows when the pipeline has a Fit node and an active service has none: Add fit node for the service copies the first Fit node's edges and models (not its guidance), sets the service, names the node `fit-<service slug>` and places it under the last one.
- **Problems**: every issue is checked as you edit. A node with an issue shows a count on its card, and the field shows the message. The list under the canvas names each (a node's issue links to the node), and the problems count in the top bar jumps to it. Save with issues focuses the list instead of sending, and a save the server refuses focuses it too. What only the server can check, such as removing a node another pipeline subscribes to, comes back after Save and shows in the list marked "refused by the server", an issue under a node named and linked like the others.
- **Conflicts**: when another version was saved since you opened the editor, Save shows "Version N was saved since you started" with Open version N (in a new tab) and Save anyway, which saves your draft as version N+1; the Save button then names that version and saves there too.
- **Save** shows the saved version's page. Leaving the editor with unsaved changes asks first.

## Approvals

The Approvals page lists the [approval nodes](pipeline.md#approval-nodes) waiting for a decision, oldest first, and how many wait ("120 waiting, oldest 100 shown" when there are more than it lists). Each shows its question, its company (a link to the lead; "no company" for a run without one), its pipeline and version (a link to the pipeline page filtered to that node's waiting runs, whose rows open into what the run's earlier nodes found), and how long it has been held. Approve decides at once; Reject asks for an optional note first. The run then goes on along the approved or rejected path, and the approval leaves the list. An approval already decided or whose run stopped says so. The page updates by itself. Your assistant can list and decide approvals too (see [Drafting with your assistant](assistant.md#what-your-assistant-can-do)).

## Offer

The Offer page holds Who we are, Services and Customer profiles, in that order. Drafts draw on all three. Leaving the page with unsaved edits asks first.

### Who we are

A text of up to 4,000 characters describing your team, with a live count and a line saying who last changed it. Save writes it; a change makes the drafts that used the old text outdated.

### Services

Add service opens a form; Duplicate, on an expanded activated service, opens it prefilled from that service. A service row expands into its details.

- **Details** hold the name, slug, pitch, price notes, target signals and disqualifiers. Edit, then Save. A new service's slug follows its name until you edit it (lowercase letters, digits and hyphens, 2 to 60). Target signals and disqualifiers are chips: Enter makes one, and pasting a list makes one per line (a comma stays in the chip).
- **Activate** asks for confirmation, then freezes the name, slug, pitch, target signals and disqualifiers. Deactivate moves it to the inactive services. Delete removes a service that was never activated. Show inactive lists the deactivated services.

Import and Export move all services as one JSON file (`willy-services.json`). Import adds services that are new and updates the ones with a known slug. A file that is not valid JSON or has an invalid service is refused with the problems listed, and a file that would change a frozen field of an activated service is refused naming it. The same bundle is `GET /services/export` and `POST /services/import` for a signed-in user.

### Customer profiles

A profile describes who buys: size range, regions, stages, industries, the roles to contact, titles, pains, triggers and the services it applies to. Add profile creates one; a profile's row shows its name, services and a short facts line (the region count when there are more than three), and expands into its whole form in place, with Save, Discard and Delete.

### Changed since

The forms save against the version they loaded. When a teammate or an assistant saved the same Who we are, service or profile meanwhile, the save is refused with "Changed by `<name>` at `<time>` via `<via>`" and a Reload button. Reload brings in the new version and keeps your own edits on top; save again to apply them.

## Insights

Pick a period (last 30 days, last 90 days, last 12 months or all time; 90 days by default). Each table follows the leads that entered in that period up to now. A row with fewer than 10 leads in its base is greyed: too few to tell.

- **Found by** has one row per pipeline that found a lead in the period. A lead counts toward every pipeline that found it, so rows do not add up. The columns are admitted (leads first seen), then ready (leads a person moved to Ready, or further along), contacted, in talks and won, each with a bar of its share of admitted and the percentage from the step before. "To ready" is the median time from admitted to first ready; "to close" is the median time from first contact to won or lost, with the number of closed leads it covers.
- **Services** has one row per service pitched, won or made ready in the period. A lead counts toward every service pitched at its latest contact, so rows do not add up. The columns are ready (leads a person moved to Ready in the period), contacted, replied (with the rate), talking, won, lost, win rate (won over contacted), time to close. "Unlisted service" holds wins where the client bought something willy does not list.

Read it to see where to spend effort: a pipeline with many admitted and few ready needs its source node's filters or limits tuned (Pipelines); a service that gets few replies needs a new pitch (activated services are duplicated, not edited, see [Services](#services)).

## System

The page has its sections, top to bottom. It updates by itself while a background worker runs ([Background worker](operating.md#background-worker)).

- **Queue** lists the queued and running jobs per capability they need (an any-of set reads "any of a, b"): how many wait and how many run, most waiting first, and "no worker offers it" on a group no live worker could take. It updates by itself, and "Nothing queued" shows when it is empty.
- **Issues** lists the warnings and errors willy and its workers raised, grouped by cause. Each shows its level, title, source and kind, how many events it covers and when it was first and last seen. Details opens an issue to show its last message and its details (such as the job and worker). Open issues come first; Resolve moves one to Resolved, open or closed. An issue that happens again reopens, an open issue quiet for 14 days resolves itself, and a resolved one is deleted after 30 days. Fix the cause named in the title, then resolve it; if it comes back, it was not fixed.
- **Workers** lists the workers that pull jobs, active ones first, with the number of live sessions or when each was last seen. Open one to see each session's build, protocol version, start, last heartbeat, running jobs, and lanes with their limits and capabilities. A worker with no live session is inactive: start it again (`bun run worker`), or check its token under Settings, Worker tokens. Revoke ends a worker's sessions at once and cannot be undone; create a new token for it instead ([Worker sessions](operating.md#worker-sessions)).

## Lead lifecycle

- A company becomes a lead (`new`) when a source node's [admission](pipeline.md#admission) creates it, or when a person adds it through the Manual pipeline.
- You move it to `ready` when it is worth contacting. willy never moves a lead itself.

### Ready

The Ready column holds the leads you moved to `ready`, plus the leads still `new` whose best score reaches the cutoff.

- A lead's score for a service is its latest readiness row for that service, written by the fit pipeline ([pipeline.md](pipeline.md)). Only services active now count, and a disqualified score never makes a lead Ready. A lead's best score is its highest such score.
- The cutoff is 50 unless the request names another, a whole number from 0 to 100 (`cutoff` on `GET /leads/ready`, `/leads/summary`, `/leads/older` and `/leads/ready/export`; anything else is refused with a 400).
- Leads come best score first, a lead with no score after every scored one, ties by company id. Each card lists its latest score per active service, the best first and disqualified ones last.
- On the board, a cutoff field beside the pipeline filter sets the cutoff (0 to 100, Enter or leaving the field applies it). It is kept in the page address as `cutoff` when it is not 50, and a value the API would refuse is ignored. Each Ready row shows a pill with the service name and score for every service at or above the cutoff that is not disqualified, best first. A live update that moves a new lead's score across the cutoff moves it in or out of Ready without a reload; a lead you moved to `ready` stays whatever its score, and a new lead in Ready can be marked contacted like any other.
- A new lead below the cutoff counts as fitting. The Older list's "Being fitted (N)" toggle, beside "Show disqualified", adds those leads to it, N being the count from `GET /leads/summary`; a lead at or above the cutoff shows only in Ready. The two toggles work independently and a search keeps them; a search offers "N more in hidden leads — show" only for matches the toggles still hide. With the toggle off and nothing in Older, the empty list names how many leads are still being fitted, with a button that shows them.
- New since your last look counts a lead once: when you moved it to `ready`, or when its first score at or above the cutoff was written. A later refit does not count it again.
- A score stays as written: editing the fit pipeline or deactivating a service changes no score already written, and a deactivated service's scores stop counting. An open board and lead page follow an activation or deactivation at once.
- `GET /leads/{companyId}/readiness` returns a lead's latest row per active service: the score, whether it is disqualified, the fit and rule hits behind it, the pipeline name and version that wrote it, and each cited finding with its kind, its URL, title and quote when it has them (`url` is `null` for a finding a person entered without one), and whether it is flagged now.

You take it from there:

- `contacted` (name the services you pitched), `replied`, `talking`, then `won`, `lost` or `cold`.
- `disqualified` and `do_not_contact` close a lead for your own reasons.
- Every move is recorded in the lead's history with who made it.

### Facts

The lead page's Facts section lists what willy holds about the company, one row per kind a fit reads: the current value, where it came from (the source link, a quote, or "entered by" and the person's name), when it was seen and, for a derived fact, the kind it was taken from. A fact none of whose sources has a value still shows as one row, with no current value, so a correction is always made on the fact itself. A string shows as it is, a research brief as its markdown, marked "written without web search" when it was; a list shows joined with commas, an object as `key: value` pairs, and a value with nothing in it as `empty`; unflagged facts with nothing in them are folded into one line naming them ("Empty: …"), and Show empty lists them as rows. Correct takes the value as JSON and marks every field that is wrong at once, the value and the source URL together.

- **Correct** opens a form with the value as JSON, an optional source URL and an optional quote, each checked once you change it or press Save; if the fact changes while the form is open, the form starts again from the new value. Save stores it as your finding, which then stands in place of what the pipelines found. A value of `null` is refused.
- **Flag** marks the finding shown as wrong: it drops out, the next finding of that fact takes its place if there is one, and the flagged finding stays listed under the fact with **Unflag**. A correction is withdrawn the same way. A fact that combines several findings (leaders, tender notices) says so: Flag there removes only the finding named on the row, and what the other findings contribute stays.

The section follows the lead's live updates, and so does the fit card's "cites a flagged finding". The routes behind it are in [docs/pipeline.md](pipeline.md).

### Fit evaluation

The lead page's Fit evaluation card has a tab per active service the lead has a score for, the best first. Refit beside its title runs the Fit and readiness pipeline on this company (and says "Refit started", or "Already running" when a run is active); it is absent when no pipeline came from that default. A tab shows:

- The score, and "Disqualified" with the rule that disqualified it or, failing that, the reason the fit gave.
- A rating for each of the service's target signals (none, weak, partial or strong), labelled with the target signals the evaluation itself was judged on, the rationale, and the rules that matched with their effect.
- When it was evaluated and by which pipeline, name and version.
- Each citation as a chip with the cited finding's kind, linking to its source; the quote, or the title when there is no quote, shows on hover and focus.

A card that cites a flagged finding says "cites a flagged finding", and the chip of that finding is outlined. A lead with no score yet says "No fit yet". The card follows the lead's live updates.

### Pipeline runs

The lead page's Pipeline runs section lists the runs on the company, newest first: the pipeline and its version, what started the run (a person, a schedule, or `started by` the pipeline whose output started it), its state, when it started, and why it waits or stopped. A run is `queued` (its steps wait for a free worker), `waiting` (a step needs a capability no live worker offers, the reason naming it, or an approval waits for a person, with its question and Decide in Approvals), `running`, `done` or `stopped`. Details opens a run into its nodes in flow order: each node's state (`running` while a worker holds its job), the ports it took, its error or why it waits, for a decided approval who decided, how (in the dashboard or over MCP), when and the note, attempts, connector, usage, duration and, for a source, how many companies it admitted, then the findings it stored with their value, source link and quote (the first 50, with "showing 50 of n" when there are more). Stop, on a run that is queued, waiting or running, asks to confirm and then stops it: its queued steps are cancelled. The section updates by itself.

### Contacts

The Lead page's Contacts card shows the lead's visible contacts one sheet at a time, with Previous and Next and a count. They are listed by name. A sheet shows the name, title, role chips, the email with whether it was added by hand or by an assistant, and their URLs.

- **Add contact** takes a name, title, email, roles and URLs (one per line). A contact needs at least one URL, or "I know this person" ticked. A name already in use is refused; a hidden name must be unhidden first.
- **Edit** changes the name, title, email, roles and "I know this person"; URLs are added and removed on the sheet (Add URL, Remove).
- **URLs** each show a badge per source with its date: a user's name or an assistant token's name. A URL you or an assistant added counts as verified; one found by willy shows "unverified" until you press Mark verified. Remove takes a URL off the contact for good. LinkedIn and X links are shown but marked "not scraped"; willy never fetches them.
- **Hide** asks to confirm and takes the person off the card. Hidden people appear under "Hidden (n)" with Unhide. An assistant never re-adds a hidden person.
- **Find people** links to a LinkedIn people search for the company while no contact has a LinkedIn URL.
- Editing or hiding a contact marks the drafts addressed to them outdated.
- The export lists visible contacts only, with their emails (see [Export](#export)).

### Drafts

The Lead page's Drafts card holds the outreach for the lead, one slot per role and service that has a draft. Your assistant writes drafts over MCP ([Drafting with your assistant](assistant.md)); you can also write one here.

- **Slots** are listed latest saved first, each as a service, a role and its addressee with a state: Current or Outdated. The first draft of a slot names its addressee.
- **Versions:** every save, by you or an assistant, is a new version of its slot and none is overwritten. The newest is the current version. Older and Newer step through them; each shows its author, the token it came through and the addressee.
- **Outdated:** the current version lists why it is out of date: Who we are or a matching profile changed, or the contact changed or was hidden. Saving a new version clears it.
- **Write** and **Edit** open a form with the addressee, email subject and body, LinkedIn note and LinkedIn follow-up. Save draft stores it as a new version; Edit starts from the current version.
- **Sending:** willy does not send. The Email, LinkedIn note and LinkedIn follow-up tabs show each channel's text with its length and a Copy button (Copy subject and Copy body for email).

## Export

Export on the Ready column downloads the ready leads the column shows, with its search and filters applied and no page limit, as one `.xlsx` workbook named for the time of the export.

- The workbook shows what the board and the Lead page show at the moment of export, in the latest state only: leads come in the board's order.
- Hidden contacts and removed contact URLs are left out. A draft whose addressee is hidden keeps its row with the addressee blank.
- The About sheet comes first: the export time, who exported it, the format version (currently 4), the cutoff and other filters and the lead count, then every sheet and column with its meaning.
- Leads holds one row per lead, with `ready_since` (when it became Ready), its best score and the services at or above the cutoff, each with its score, in one comma-joined cell. Offer and Offer terms describe your services and join to the other sheets by `service_slug`.
- Pitched, Found by, Contacts, Contact URL sources, Drafts, Notes and Attachments hold one row per item and join to Leads by `lead_id`. A draft's outdated reasons join to Drafts by `draft_id`; a contact's URL sources join to Contacts by `contact_id`.
- No cell holds JSON, and list items are rows of their own. The exceptions are a contact's `role_kinds`, a comma-joined list of role names from a fixed set, and a lead's `services`.
- Times are ISO 8601 in UTC. Text past Excel's 32,767-character cell limit ends with `… [truncated]`, and characters XML forbids are removed.
- There is no cap on leads, and the button reads Exporting… meanwhile. A sheet that would pass Excel's 1,048,576 rows is refused with a 422 naming the sheet; that and any other failure show as a message under the Ready heading.

The same export is `GET /leads/ready/export` with the board's `q`, `foundBy` and `cutoff`, for a signed-in user.

## Entries and attachments

The quick-entry bar on a lead writes an entry to its log.

- An entry is a note of up to 10,000 characters and up to 20 attachments, each up to 50 MiB.
- Entries carry their author and time. Any signed-in user can delete any entry, and deleting an entry deletes its attachments.
- Attachments go to a private bucket: the browser uploads straight to the object store, and opening one uses a short-lived download link. Without object storage, entries stay text-only (see [Object storage](operating.md#object-storage)).
- Attachments that lose their entry, uploads never attached to an entry (after 24 hours) and objects the store could not delete are removed by a background sweep, which retries until the store accepts the delete.

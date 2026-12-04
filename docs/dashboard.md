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

On the Leads page, move a lead between states by dragging it or from its menu. A move can be undone from its toast for a few seconds; do not contact asks to confirm and cannot be undone.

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

### Contacts

The Lead page's Contacts card shows the lead's visible contacts one sheet at a time, with Previous and Next and a count. Proposed addressees come first, in slot order (see [Addressees](pipeline.md#addressees)), then the rest by name. A sheet shows the name, title, role chips, the email with whether it was added by hand or by an assistant, the customer profiles the person matches, and their URLs.

- **Add contact** takes a name, title, email, roles and URLs (one per line). A contact needs at least one URL, or "I know this person" ticked. A name already in use is refused; a hidden name must be unhidden first.
- **Edit** changes the name, title, email, roles and "I know this person"; URLs are added and removed on the sheet (Add URL, Remove). A title, roles or email you set is kept when contacts are next merged ([Merging](pipeline.md#merging)).
- **URLs** each show a badge per source with its date: "leader fact", a user's name or an assistant token's name. A URL you or an assistant added counts as verified; one found by willy shows "unverified" until you press Mark verified. Remove takes a URL off the contact for good. LinkedIn and X links are shown but marked "not scraped"; willy never fetches them.
- **Hide** asks to confirm and takes the person off the card. Hidden people appear under "Hidden (n)" with Unhide. Neither willy's merge nor an assistant re-adds a hidden person.
- **Find people** links to a LinkedIn people search for the company while no contact has a LinkedIn URL.
- Editing or hiding a contact marks the drafts addressed to them outdated.
- The export lists visible contacts only, with their emails (see [Export](#export)).

## Export

Export on the Ready column downloads the ready leads the column shows, with its search and filters applied and no page limit, as one `.xlsx` workbook named for the time of the export.

- The workbook shows what the board and the Lead page show at the moment of export, in the latest state only: each lead's rank, score and top fit are the board's, facts use the Lead page's values, and a fitted service's rule columns come from its fit.
- Hidden contacts and removed contact URLs are left out. A draft whose addressee is hidden keeps its row with the addressee blank.
- The About sheet comes first: the export time, who exported it, the filters and the lead count, then every sheet and column with its meaning.
- Leads holds one row per lead with its `rank`. Offer and Offer terms describe your services and join to the other sheets by `service_slug`.
- Fits, Rules, Facts, Fact sources, Signals, Contacts, Drafts, Notes, Evidence and the smaller sheets hold one row per item and join to Leads by `lead_id`. A draft's outdated reasons join to Drafts by `draft_id`; Signal fields join to Signals by `signal_key` with `step`, since two steps can find the same key.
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

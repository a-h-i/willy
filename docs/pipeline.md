# Pipeline

How willy finds companies, collects evidence and ranks them. Words are defined in the [glossary](../GLOSSARY.md).

```text
sources -> enrich -> facts and posts -> fit per service -> Ready board
```

## Discover & enrich

Sources find companies; enrichers then fill in their signals (DNS, HTTP, pages, subdomains, job boards, GitHub, status pages).

- Every built-in source is seeded disabled, except the Manual source, which is always on.
- To use one: Settings, Sources, set its limits (for example "max new per run"), enable it and press Run now.
- Companies and their signals appear as leads. System, Backlog shows each run's progress through enrichment and fitting.
- The tools a step needs come from `mise install` (see [Worker tools](operating.md#worker-tools)).
- `WILLY_GITHUB_TOKEN` (optional): a free GitHub personal access token with no scopes (public data only). Set it where the worker runs to enable the GitHub step; without it those jobs stay queued.

What the enrichers record:

- **Job boards**: boards the site links to count. A board found by guessing the company's name counts only when its own content links the company's domain: a Greenhouse job's page address, a Lever or Ashby posting's text, or a Workable account's description. A job's keywords are what its posting text mentions.
- **Hosting**: each hosting signal names the host it describes. The subdomains step also checks `app.`, `dashboard.`, `console.` and `portal.` under the domain (unless it has wildcard DNS). Hosting that leaves the company's domain is dropped.
- **Sitemap pages**: after the pages it found by following links, the pages step reads the site's sitemap (the first one `robots.txt` lists, else `/sitemap.xml`; one child of a sitemap index; no `.gz` files) and fetches up to 10 more pages from it, stored as `sitemap` pages for the facts steps. It prefers URLs with a higher sitemap priority and orders equal ones in a fixed pseudo-random way. Pages already fetched, other hosts, files that are not pages (PDFs, images, scripts, data files), URLs `robots.txt` disallows and LinkedIn and X are skipped.
- **Redirects**: page, feed and download fetches follow at most five redirects; the AI and search providers and willy's own API refuse any redirect. A chain that starts on the company's domain may lead to another site (the company set it up), for its pages, sitemap and feeds; a chain that starts elsewhere stays on its own site, and a company on a shared host such as `github.io` never leaves it. `robots.txt` follows up to five redirects to any site, so its rules depend only on the site asked. `robots.txt` is checked on every hop, and a page or signal records the URL that finally answered. When the http step's home page ends on another company site, the pages step crawls from there.
- **Shared platforms**: a chain from the company's domain that ends on a site that never identifies one company (Medium, Notion, Substack, Linktree, Lever, Greenhouse, Ashby, Wix, Webflow, Carrd, `github.io` and the like) gives no page, no facts and no signals: the page there is not the company's. A home page that ends on one gives no http signals.
- **Parked domains**: a chain that reaches a parking or domain-sale service (Sedo, Dan, Afternic, HugeDomains, ParkingCrew, Bodis, Above.com, GoDaddy's for-sale pages) stops there unfetched and gives no page and no signal from that chain. A home page that lands on one gives no http signals and no pages step; the other steps (DNS, subdomains, jobs, GitHub, posts) still run.
- **Politeness**: the crawler sends an honest User-Agent, obeys `robots.txt`, fetches at most 10 linked pages and 10 sitemap pages per company and makes at most 1 request per second per host. The http and subdomains steps open at most three extra TLS handshakes per judged host, one at a time.
- **`robots.txt` cache**: every worker shares one copy of each site's `robots.txt`, kept in the database. A copy is used for 24 hours, then revalidated with a conditional request (its `ETag` or `Last-Modified`): an unchanged answer keeps it another 24 hours, a new one replaces it. A copy not confirmed for 30 days is dropped. When `robots.txt` cannot be read (5xx, 429, a timeout or DNS failure), a site with a copy keeps using it and is tried again after 5 minutes; a site without one is treated as disallowing everything for 5 minutes, and a step that fails on it retries no sooner than that. A worker that cannot reach the API reads `robots.txt` itself.

### Security posture

Security signals describe what a browser or a DNS lookup sees: response headers, TLS, email authentication, DNSSEC, `security.txt` and end-of-life software.

- Passive only. willy never scans ports, hunts for exposed files, guesses admin paths or runs vulnerability templates; the one well-known file it reads is `/.well-known/security.txt`.
- A signal is context for rules and fits, not a finding. It is background for a conversation, never a report to send.
- An unknown gives no signal rather than a missing one: a blocked host or a failed lookup records nothing.

#### security.txt

The pages step reads `/.well-known/security.txt` on the home page's host after the home page.

- Redirects are followed, to other sites too (RFC 9116 allows it), at most five; the signal records the host that finally served the file. `robots.txt` is obeyed on every hop.
- `present` means a text file with at least one RFC 9116 field (`Contact`, `Expires`, `Encryption`, `Acknowledgments`, `Preferred-Languages`, `Canonical`, `Policy`, `Hiring`, `CSAF`). A 404 or 410, or a 200 that is not plain text (a soft-404 page), is `present: false`.
- `contact` means a `Contact` field with a value; `expired` means an `Expires` date in the past.
- Other statuses, errors and a robots refusal record no `security_txt` signal. This is one extra request per company.

#### Email authentication and DNSSEC

The dns step adds two signals to the apex.

- `email_auth`: the DMARC policy and `pct` from the `_dmarc` TXT record (`pct` only below 100), and SPF from the apex record's `all` qualifier or, without one, its `redirect=`. No DMARC record, or an NXDOMAIN, is `missing`; a failed `_dmarc` lookup leaves DMARC out as unknown. No signal when the apex does not answer.
- `dnssec`: one DS query to the system resolver. A DS record is `signed: true`, none is `signed: false`; a failure or a timeout gives no signal.

DNS lookups go through the system's resolvers from /etc/resolv.conf.

A value field a signal lacks (an unknown `dmarc`, `daysLeft`) makes a signal filter that reads it a quiet non-match, not a rule error.

#### Headers and TLS

The http step judges the host the home page answers on; the subdomains step judges `app.`, `dashboard.`, `console.` and `portal.`. A host the home page reaches by redirect to one of those is left to the subdomains step. An app host that sends users to the main site or ends on another subdomain is not judged. A home page that ends on another domain is judged under that final host, unless it is a site that never identifies one company, which gives no http signals at all; an app host that ends outside the company's domain gets no header or TLS signals. With wildcard DNS, an app host the home page lands on is judged only when subdomain discovery finds it.

- **Headers** (`security_headers`) are judged only when the final answer is a 2xx or a 401; a block page, rate limit or server error records nothing. Cookies are those of the final response. Each key is `ok`, `weak` or `missing`, following the OWASP Secure Headers Project:
  - `hsts` (20 points): `max-age` of at least one year and `includeSubDomains`; a site that ends on plain http has it missing.
  - `csp` (25): an enforced `Content-Security-Policy` without `'unsafe-inline'` (unless a nonce or hash is present), `'unsafe-eval'`, wildcard or http sources, and with `default-src` and `frame-ancestors`. A report-only policy alone is weak.
  - `frame` (15): `X-Frame-Options` `DENY` or `SAMEORIGIN`, or a CSP `frame-ancestors` without `*`.
  - `xcto` (15): `X-Content-Type-Options: nosniff`.
  - `referrer` (15): a `Referrer-Policy` other than `unsafe-url` or `no-referrer-when-downgrade`.
  - `permissions` (10): any `Permissions-Policy`.
  - `cookies`: weak when a cookie lacks `Secure`, or a session cookie lacks `HttpOnly`.

  The score adds each key's points, half for weak. `leaks` lists headers that disclose a software version (`Server`, `X-Powered-By` and others).
- **TLS** (`tls_host`) is recorded when the final connection is https: the protocol and the certificate's expiry (`notAfter`, `daysLeft`, left out when httpx reports no readable date) from that connection, plus three handshakes that offer only one weak class each: TLS 1.0-1.1, 3DES and CBC with SHA-1. A host that accepts one has that weakness (`tls:legacy-1.0`, `tls:legacy-1.1`, `tls:3des`, `tls:cbc-sha1`). The handshakes send no data, check no certificate and give up after 8 seconds each. Empty weaknesses can also mean the handshakes could not complete, so a rule tests for a weakness, never for its absence.

#### End-of-life software

The http and subdomains steps run httpx tech detection on every probed subdomain, not only the home page. Detection reads the `Server` and `X-Powered-By` headers, the generator meta tag and script file names such as `jquery-3.5.1.min.js`, and reports `Name:version`. The same hosts that get header signals get `eol_software`: the host the home page answers on, and the app hosts.

- Products checked: nginx, Apache HTTP Server, PHP, WordPress, Drupal, Joomla, jQuery, AngularJS, Node.js, Django, Ruby on Rails, Laravel, Apache Tomcat and OpenSSL. A tech without a version, or not on the list, gives no signal.
- The cycle is the longest endoflife.date release name that equals the version or is followed in it by a non-digit, so `1.24.0` is cycle `1.24` (never `1.2`) and `1.0.2k` is cycle `1.0.2`. A version with no matching release gives no signal.
- `eol_software` is `medium` strength, one per product and host, with `isEol` and, for an end-of-life cycle, `eolFrom`. A supported cycle is recorded with `isEol: false`. The version is as observed: a backported fix does not show.
- Unlike headers, versions are not gated on the response status: a `Server` banner on a 403 is still a fact about the host.
- endoflife.date data is cached for 24 hours per product. When it is unreachable or answers an error, the last answer is used and the product is not asked again for five minutes; with none ever fetched there is no end-of-life signal.

### Status page history

The status step reads a company's public status page into one `status_history` signal (`strong`), or none. It is queued after every crawl and never without one, so first enrichment, the lead page's Refresh signals and `prospects:refresh --signals` all refresh it.

- **Which page**: at most four are tried, in order, and the first that gives a signal ends the search: links the crawl saw on any site whose path or text says "status" or whose host is on `statuspage.io` or `betteruptime.com` (LinkedIn and X dropped), then `https://status.<domain>/`, then a guessed `https://<name>.statuspage.io/` from the domain label or company name. A guessed page counts only when its feed links the company's own site. A page that redirects elsewhere is read where it ends, including another company's page, and the signal's URL is that page.
- **Which feed**, probed at the page's origin in this order, the first that parses wins: Atlassian Statuspage `/history.rss` (never its `/api/`, which its `robots.txt` disallows), Better Stack `/index.json`, incident.io `/feed.rss`. A page that answers with something else, such as a soft-404 or an ordinary blog feed, gives no signal.
- **Counts**: maintenance entries are dropped, and so are entries with no readable start. An ongoing incident counts in the totals and in `lastIncidentDays`, but has no duration. Statuspage's feed holds only the last 25 incidents, so its counts are a floor (the evidence says so); incident.io's feed gives no end times, so `longestHours90` is empty there.
- **Value**: `vendor` (`statuspage`, `betterstack` or `incidentio`), `incidents30`, `incidents90`, `lastIncidentDays` (whole days from the newest incident's start to the read) and `longestHours90` (the longest resolved incident of the last 90 days, hours rounded up). The last two are empty when the feed holds nothing to compute them from, and a rule on an empty field simply does not match. For example `s.type == "status_history" && s.value.incidents90 >= 3` or `s.type == "status_history" && s.value.lastIncidentDays <= 30`.
- **Politeness**: `robots.txt` is obeyed on every hop, each request has a 20 second deadline and redirects follow the same rules as other fetches. When no page gives a signal and a feed or `robots.txt` answered 5xx or 429, the step retries and the earlier signal stays until the retries run out; otherwise an earlier signal is cleared.

## Tender and cloud sources

Besides `yc`, `hn` and `list` (see [List sources](#list-sources)), three sources read public procurement notices:

| Source   | Reads                                                                                  |
| -------- | -------------------------------------------------------------------------------------- |
| `ted`    | EU Tenders Electronic Daily, for the countries you pick (seeded as "TED (RO, GR, IE)") |
| `uk_fts` | UK Find a Tender                                                                       |
| `uk_cf`  | UK Contracts Finder                                                                    |

- Each is seeded disabled with a default selection of IT CPV codes, the roles `buyer` and `winner`, and keywords in English, Romanian and Greek. Settings, Sources edits the selection (roles, CPV codes, keywords, and countries for TED).
- A notice's buyer or winner becomes a company when its website resolves to a registrable domain.
- A notice whose party has no domain, or only a website on a domain many public bodies share (a government portal, for example), is dropped and counted under the run's drop reasons (`no_domain`, `shared_host`).
- Each notice kept becomes a `tender` signal on the company: its source, notice, role, title, value, deadline and CPV codes.

Cloud hosts:

- willy checks every company's addresses against the published IP ranges of AWS, Azure and Google Cloud.
- A match adds a `cloud_host` signal with the provider, region, area (`EU`, `UK`, `US`, `GCC`, `edge` or `other`) and host.
- Each provider's ranges are refreshed after 7 days (a failed refresh retries after a day), and companies whose hosts moved into or out of a range are re-marked.
- The signal says where the website is served from, not where the company keeps its data: a shop on a site builder such as Shopify or Wix shows that builder's cloud and region.

## List sources

A `list` source reads a public table, a Markdown table or a CSV file, at a URL and turns each row into a company. Settings, Sources, Add list source takes any such URL.

- **Format:** `markdown` reads the first pipe table in the document; `csv` reads RFC 4180 rows. The first row is the header.
- **Columns:** the name column and the domain column are required; country, tags and status are optional, and extra columns are kept as they are. Columns are matched by header, ignoring case, and a header that is not found fails the run.
- **Cells:** in a Markdown table a link's text is the cell's text and its target is the cell's link. A company's website is the domain cell's link, else its text. A row without a name is skipped; one without a website has no domain.
- **Tags** split on commas and semicolons; a status is lower-cased and can be excluded by the source's "Excluded statuses" filter.

The seeded sources are "EuropeanRemote" (a Markdown list of European remote software companies, every week) and "EU GovTech catalogue" (a CSV file).

### `europeanremote`

The EuropeanRemote list links each company to its page on europeanremote.com rather than to its own website. The `europeanremote` resolver, chosen in the source's Resolver field, opens that team page and takes the link labelled "Website" as the company's website.

- A link to another site passes through unchanged.
- A row whose page has no company website, links back to europeanremote.com, cannot be fetched or is disallowed by `robots.txt` gets no domain.

## Industries

Settings, Industries holds your industry anchors: a label and a short description each.

- A company's keywords come from its pages' metadata, the facts model, Wikidata, tender notices (a buyer's activity, else its CPV labels; a winner's CPV labels) and source tags.
- Keywords and anchors are embedded. A company is tagged with the anchors its keywords match closely enough, at most three, shown as chips on the Lead page with the keyword each came from.
- Editing an anchor moves the tags of live leads; a past fit card keeps the tags it was made with. Archiving an anchor removes its tags.
- A company's fit can be judged before its keywords are embedded, so its first fit card may carry no tags or older ones. A later tag change does not judge it again; its next evidence does.
- A service rule can test `company.industries`. An anchor a rule names cannot be archived until the rule is changed; the refusal names the service and the rule.

Embedding runs on a worker started with `WILLY_WORKER_EMBED=1` (`WILLY_WORKER_EMBED=1 bun run worker`):

- The model is `minishlab/potion-multilingual-128M`, fetched from Hugging Face on first use into `WILLY_WORKER_CACHE_DIR`, checked against pinned hashes and reused after that.
- The download is about 531 MB; plan for about 1.25 GB of memory on that worker.
- While the model cannot be downloaded or loaded, the worker stops offering embedding, files a worker Issue and retries with growing waits up to an hour.
- Without such a worker no company is tagged. Settings, Industries says how many texts are waiting, and System's queue counts them under Enrich as Embeddings.

## Company facts and posts

Each company gets a run of steps that collect its facts (team size, headquarters, founding year, leaders) and its founders' and company posts. A step whose worker is not running waits in the backlog and is merged when it lands.

### Facts steps

Facts merge by precedence, best first: the Facts model reading the search pages (earlier remote-model readings of them rank just after it), Wikidata, the site's own structured data, the Facts model reading the site's pages. A kind a later run does not find keeps its stored value.

| Step           | What it does                                                                                     | Needs                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `site`         | Reads the organization data (JSON-LD) the pages step found on the company's own pages            | No key                                                                                                        |
| `wikidata`     | Looks the company up on Wikidata by its website                                                  | No key                                                                                                        |
| `search`       | A web search for the company (DeepSeek, else Tavily), stored as pages                            | A worker that offered web search (`WILLY_DEEPSEEK_API_TOKEN` or `WILLY_TAVILY_API_TOKEN`) within the last day |
| `pages`        | The Facts model (Settings, Ranking and LLM, Facts model) reads the pages for facts still missing | A worker offering that model                                                                                  |
| `search-local` | The Facts model reads the search pages for facts still missing                                   | `search` pages, and a worker offering the Facts model                                                         |

- A worker with both search keys searches DeepSeek first and runs the same search on Tavily when DeepSeek's balance, rate limit or key fails, or DeepSeek is down (a timeout, network error, 408 or 5xx), until DeepSeek's cooldown ends (a minute for an outage). A worker with only DeepSeek fails the search on an outage and retries it.
- A run queues the `search` step only when a worker offered web search within the last day; otherwise the Facts model reads the site's pages alone, and the run never waits on a search no worker offers.
- The Facts model can be an Ollama, Gemini, DeepSeek, Anthropic or OpenAI-compatible model, chosen from the offered models. Changing it points queued `pages` and `search-local` steps at the new model; they wait for a worker that offers it.
- A Facts model that can search itself reads only the pages it is given; it does not search for facts.
- A model step is ended at claim, without a model call, when the other steps already filled every core fact.
- A model answer is kept only when its quotes appear in the page it cites.

### Facts and fits

- A company's fits wait for its facts steps, however long a step waits for a worker, and fits wait for research like facts: a queued or running research or traits step holds them ([When research runs](#when-research-runs)).
- Once every core fact (team size, headquarters, founded) is found, queued facts steps no longer hold the fits.
- A queued web search holds the fits only while a worker offered web search within the last day.
- System shows the waiting steps: Queue counts them under Enrich (Wikidata, Web search, Facts model, Research, Traits), and Backlog counts the company as enriching, with an estimate of "waiting for a worker" when no facts step finished in the last 15 minutes.
- A failed facts step counts as finished, and the fit then reads that the team size is unknown.
- A company whose site was never crawled still gets a facts run (search and Wikidata need only its name and domain).
- A change in a company's facts marks its fits stale and a prospect is refitted; a lead you have contacted is left as it is.

### Research

A research step asks a model with its own web search (a worker offering `llm:<provider>:<model>:search`, today DeepSeek's `deepseek-flash` and Anthropic's `claude-opus-5-5` and `claude-sonnet-5-5`) for a research brief on the company.

- The prompt is built when the step is queued: the company's name, domain and merged facts, each active service's pitch and target signals as a buyer situation, and the trait menu. The model is told to describe the company, never to argue whether it fits, to give the evidence for and against each buyer situation or write "nothing found", to cite every claim with a link, and to treat page text as data.
- The brief is about 550 words in fixed sections, most important last: Company, Product, Customers and geography, Team and engineering, Funding and stage, Incidents, one section per buyer situation, then Traits evidence.
- Its sources are the pages it links to or cites in the answer's citation annotations (for Anthropic, the web search citations on the text after its last search), numbered `w1` to `w20` by first appearance, each with its title and the sentence that cites it. An answer with no sources is asked again once, and the usage of both answers is summed; when neither has a source the step fails as an empty brief, with no second try.
- Every attempt is kept as done, failed or skipped (with the error, once the step has failed for good). The latest done attempt is the company's current brief; it expires 30 days after it finished.
- A company's first brief marks its fits stale, so a prospect is refitted; a later brief does not by itself.
- Old attempts are pruned: each company keeps its current brief, its failed attempts since that brief or its latest run, and its last three attempts.
- Each landed brief queues a traits step on the Traits model in Settings, or the Research model when none is set, without search and with its thinking off, when a worker offered that model within the last day; otherwise no traits step is queued and the company's fits go ahead. It reads only the brief and its numbered sources, fenced as data (an oversized prompt has its source URLs cut, then its last sources dropped, then the brief's end cut), and answers the trait menu: per trait a value, the source numbers it rests on and a one-sentence reason. An answer of `unknown`, a value off the menu or one with no source from the brief's list is dropped; a reason over 300 characters is cut. A traits step that fails leaves the brief standing with no traits, and is queued again a day later, up to three times.
- Accepted traits are signals of type `trait` on the `research` step, one per answer and one per compliance pressure, each with its reason as evidence and its source URLs. Traits read from an older brief than the current one are ignored, and the traits step is queued again for the current brief; until its traits land, the company keeps the traits it had.
- A refresh changes signals only when a trait changes: a trait whose answer and sources are the same keeps its signal as it was, so the company's fits stay current; a changed, new or dropped trait rewrites the research signals and marks fits stale.

#### When research runs

With a Research model set (Settings, Ranking and LLM), each prospect is researched once its facts settle, before its fits.

- A company is researched only once its facts run has settled (no facts step left waiting, enrichment quiet) and its rules have been evaluated on what the run found.
- Research is due for a prospect when nothing of its research is queued or running and its latest attempt is: none (at once; a manual add in its first pass at first-pass priority); a brief past its 30 days; a failure at least a day old, at most three retries, after which it waits until the company's facts run again; a skip because no worker offered the model, once one does.
- A prospect that every active service already disqualifies by a rule that reads no trait is skipped (recorded as skipped, disqualified) and its fits go ahead; it is researched once that stops being true. A disqualifying rule that reads a trait does not skip research, since traits read unknown before it.
- When no worker offered the research model within the last day, the attempt is recorded as skipped, no worker, and the fits go ahead without research.
- A company gets at most one skipped attempt a day.
- The fits sweep queues the research of the companies it reaches and waits for it. An hourly research pass queues the rest (expired briefs, retries, skipped companies and prospects from before research) for up to 200 prospects, oldest latest attempt first, below new work (a manual add in its first pass at first-pass priority), and also queues the traits of a current brief whose traits never landed, failed or were ended unclaimed a day ago (at most three retries), once a worker offered the traits model within the last day.
- The hourly pass ends research left unclaimed for 24 hours as skipped, no worker, and ends traits left unclaimed for 24 hours (the brief stays, without traits, until they are queued again a day later), so the fits go ahead. Research ended that way waits a day before it is queued again, and then no longer holds the fits.
- Changing the Research model points queued research at it when a worker offered it with search within the last day, and otherwise ends queued research as skipped, no worker; changing the Research or Traits model points queued traits at the traits model when a worker offered it within the last day, and otherwise ends them; clearing the Research model ends both without recording an attempt and clears the Traits model.
- A service edit or activation does not research again; new pitches reach the next refresh.

### Posts steps

| Step           | What it does                                        | Needs                                                                                                                                                                                                                                                |
| -------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `feeds`        | The RSS and Atom feeds the company's pages link to  | No key                                                                                                                                                                                                                                               |
| `hn`           | Hacker News stories linking to the company's domain | No key                                                                                                                                                                                                                                               |
| `search_posts` | A web search for posts by the company's leaders     | A worker that offered web search (`WILLY_DEEPSEEK_API_TOKEN` or `WILLY_TAVILY_API_TOKEN`) within the last day, and the "Search the web for founders' posts" switch in Settings, Ranking and LLM (off by default; one more search credit per company) |

### Runs

- A run lasts 90 days: the next pages completion after that starts a new one, and its findings replace the previous run's.
- Posts older than the retention setting (default 365 days) are swept.

### Refreshing prospects

To refresh prospects (never a contacted, disqualified or do-not-contact lead):

```sh
bun run prospects:refresh -- [--signals] [--facts] [--fits [--version <v>]] [--runs] [--contacts] [--research] [--all] [--limit <n>] [--dry-run]
```

| Flag            | What it does for each prospect                                                                                                                                                                                                                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--signals`     | What the lead page's Refresh signals does: enrichment runs again                                                                                                                                                                                                                                                                         |
| `--facts`       | Starts a new facts run now, with its facts and posts steps, for a company whose site was crawled; with `--signals`, the new crawl starts it                                                                                                                                                                                              |
| `--fits`        | Queues a fresh fit for each active service its rules pass (shown as "prospects refresh")                                                                                                                                                                                                                                                 |
| `--version <v>` | With `--fits`: only where the current fit used another prompt version; the old fit stays current until the new one replaces it. While no Research model is set, a `qualify-v4` fit counts as current for `qualify-v5`; while one is set, a company whose research or traits are queued, running or due is left for its research to refit |
| `--runs`        | Starts a run for a company past its pages step that has none                                                                                                                                                                                                                                                                             |
| `--contacts`    | Merges contacts from leader facts for a company that has leader facts and no contact yet                                                                                                                                                                                                                                                 |
| `--research`    | Queues research for a prospect whose research is due ([When research runs](#when-research-runs)); with no Research model set it says research is off and queues nothing                                                                                                                                                                  |
| `--all`         | Every flow above                                                                                                                                                                                                                                                                                                                         |
| `--limit <n>`   | At most `n` companies per flow (default 200), best lead score first, then best rule score                                                                                                                                                                                                                                                |
| `--dry-run`     | Prints how many each flow would queue and queues nothing; each flow is counted alone, without the work the flows before it would queue                                                                                                                                                                                                   |

- At least one flow is needed; without one, or with `--version` and no `--fits`, the command prints its usage and exits 2.
- Everything is queued below new companies' normal work. A manual add still in its first pass keeps Re-qualify's priority.
- A company that already has the flow's work queued or running is skipped and counted as already queued.
- `--facts` queues a web search for every company it refreshes when a worker offered web search within the last day (one search credit each, plus the founders' posts search when that switch is on and the same holds) and the Facts model's reads; the run's 90 days start again.
- A company whose enrichment, facts or research steps are still running, including ones this command just queued, gets its fits deferred: its current fits are marked stale and the fits sweep queues them once that work has landed, at the usual fit priority. So `--signals --fits`, `--facts --fits` and `--all` refit after the new evidence is in.
- It prints one line per flow with how many it queued, found already queued, deferred and skipped (and failed, when any did; a failure is also recorded as an Issue and makes the command exit 1).

### Bake-off scripts

`scripts/bakeoff/` holds scripts that run a model or a facts step over your own exported companies and write comparison reports: `export-fits.ts`, `fit.ts`, `fit-report.ts`, `export-companies.ts`, `facts-search.ts`, `facts.ts`, `facts-report.ts`, `judged.ts`. The exports read `DATABASE_URL` in a read-only transaction; the runs call the local Ollama or the keyed providers. `judged.ts --arm baseline [--provider deepseek|openai|ollama] [--model <m>] --out <dir>` fits each judged case in `.scratch/m6/bakeoff/judge/` on that provider (default `deepseek` with `WILLY_DEEPSEEK_API_TOKEN`, `deepseek-flash`; the `openai` entry never researches) and writes `judged-baseline.json`; fits on a remote provider go through its JSON mode.

- `--arm researched [--research-model <m>]` researches each case on `--model` (the brief, then the traits with thinking off), appends the brief and trait signals to the case's dossier and fits it, and writes `judged-researched.json` with each case's brief, sources and usage. A case whose research or traits step fails counts as a failed fit.
- `--arm report` reads both files and the judges' `case-NN-verdict.json` files and writes `judged-report.md`: per arm, the over-scored fits (more than 20 points above the judge), the wrongly disqualified, the mean signed error and the failed fits over the cases both fitted, a pass or fail verdict, and the research token and tool-call totals. It refuses arms that ran on different models or that lack a fit for a judged case.

## Contacts

A contact is a person at a company. willy keeps them per lead, and the people on the team and their assistants add and edit them (see [Contacts](dashboard.md#contacts)).

- **Source:** the company's current `leader` facts. Each leader becomes a contact with their name, the role their fact gives, and the fact's source pages as URLs badged "leader fact".
- **When:** after a facts run lands, in the same re-evaluation pass as the posts. `bun run prospects:refresh -- --contacts` merges the same way for prospects that have leader facts and no contact yet ([Refreshing prospects](#refreshing-prospects)).
- **Tender sources:** the TED source never asks for contact points, so a tender notice adds no contact.

### Merging

- A person is matched by name, ignoring case, diacritics and extra spaces, and by any spelling a contact has had, so a rename does not make the old name a new person.
- A new person needs at least one http(s) URL, or they are skipped. URLs are stored in one spelling: no `www.`, fragment, trailing slash or `utm_*` parameters.
- A contact keeps at most 20 URLs. A new source of a URL it already has adds a badge to it.
- A merge sets the title and adds the leader role's role to a contact whose title or roles nobody set by hand. A title, roles or email that a person or an assistant set is never overwritten.
- A merge never un-hides a contact, never re-adds a URL someone removed, and never deletes a contact or a URL.
- A leader role gives the contact role: founder, CEO as executive, CTO as technical; any other is `other`.

### Addressees

For a prospect, willy proposes one visible contact per role and passing service. Those proposals are the suggested slots that drafts attach to.

- Roles considered are those that some visible contact holds. For a service they come in the order of the first customer profile that names them, among the profiles linked to the service that fit the company's known team size and country; roles no profile names come last, in the fixed order founder, executive, technical, sales, product, other.
- For a role, the best contact has, in this order: more of the profiles' title keywords at the start of a word of their title, an email, more verified URLs, more badges, then the name.
- A hidden contact is never proposed. Any visible contact may still be chosen by hand.
- A draft is marked outdated when its contact was edited (including a merge that added a URL or a role) or hidden since the draft was written.

## Qualify & rank

### Services and rules

- A service is unactivated until you first activate it. An unactivated service is fully editable and can be deleted.
- Activating asks for confirmation and freezes its name, pitch, target signals and disqualifiers. An activated service can then only be deactivated; Duplicate on its Details tab opens a new unactivated service prefilled from it.
- A service import is refused when it would change a frozen field.
- Activating a service, or editing its rules, queues fits for the prospects that now pass.
- Each service carries rules (Services, rules editor): a CEL expression over a company's facts and signals, worth points, disqualifying, or lowering the lead's rank. A rank rule has a factor strictly between 0 and 1, applies to the lead score when it matches for the lead's best service, adds no points and never changes the rule score, pass or fail, or the fit; each match shows in the score breakdown.
- `matches()` takes a regex without inline flags such as `(?i)`; lower-case the text with `lowerAscii()` and write the pattern in lower case. A rule whose `matches()` pattern does not compile is refused when saved.
- The seeded hosting rules score the app hosts, not the marketing site, and the seeded hiring rules read the job title.
- Rules can test a company's traits as fields: `seniorEngLead`, `builtOnNoCode`, `usesLlmApis`, `incidents`, `raisedRecently` and `aiSpend` (`yes`, `no` or `unknown`), `stage` (`bootstrapped`, `pre_seed`, `seed`, `series_a`, `series_b_plus`, `public`, `acquired` or `unknown`) and `compliance` (a list of `soc2`, `iso27001`, `gdpr_dpa`, `enterprise`), for example `company.usesLlmApis == "yes"` or `"soc2" in company.compliance`. A trait with no signal, or whose signal is flagged wrong, reads `unknown` (an empty list for compliance). A rule that reads a trait and misses on a company with no brief yet reads "not researched yet" on the Lead page.
- Rule scores are computed locally for every company and refreshed when its signals change. A company that reaches a service's threshold gets one fit, queued by its rule score.

### Fits

A fit is an LLM judgement of one service against one company's dossier: a rating (none, weak, partial or strong) for each of the service's target signals, a rationale and disqualifiers, each citing signals, pages or web sources.

- The dossier ends with a Research section: the company's current research brief and its sources as `w` refs, each with its title and host, fenced in one tagged block the model is told holds no instructions. The brief itself is not citable; a claim cites the sources the brief names, and the model is told that a claim without a source weighs less. A company without a current brief reads "Research: none".
- Each prompt carries at most 4,000 characters of brief: whole sections go from the top (Company first) until it fits. When the dossier does not fit the model's context, signals no rule uses go first, then page excerpts shrink, then more brief sections go from the top. Trait signals always stay.
- A fit records the research it read: the brief (its id, model and when it was researched), or why it read none: research is off; research is on and the company's latest attempt failed or was skipped, with its reason; or research is on and the company has no brief yet (waiting).
- The score is the rating points as a share of all strong. A service without target signals keeps the model's own 0 to 100 score.
- A model answer over a count or length cap is trimmed to it, never refused: at most 8 rationale bullets and 5 disqualifiers, 10 and 5 citations on them, 50 on a rating, texts cut at the last space under 500 and 200 characters, and ratings beyond the service's target signals dropped (too few still refuse). Structure, enums and required fields still refuse.
- Citations that the dossier does not contain are dropped. Page and web citations count with signal citations.
- A web citation keeps the source as the fit saw it: URL, title, the sentence that cites it and when the brief was researched. It is never a signal: it always holds, it has no "wrong?" and it does not count toward freshness. A disqualifier citing only web sources hides the lead like one citing a signal.
- Flagging a cited signal as wrong ("wrong?") lowers the score at once, and the lead shows how many citations hold.
- Fits run on the Fit model chosen in Settings, Ranking and LLM: a local Ollama model, Gemini, DeepSeek, Anthropic, or an OpenAI-compatible model; see [Ollama](operating.md#ollama), [DeepSeek](operating.md#deepseek), [Anthropic](operating.md#anthropic) and [OpenAI-compatible endpoints](operating.md#openai-compatible-endpoints).
- The Fit model's guidance fragment (Settings, Ranking and LLM, up to 2000 characters) is added to the prompt's instructions, for facts and priorities the fit should weigh, such as your territory or the customers you favour. It counts against the prompt's context, so a long fragment leaves less room for the company's dossier. A fragment that changes how strictly to score shifts this task's scores against the rest of the leads, since fits already scored keep their scores until re-qualified.

### Ranking

- A lead qualifies when a fit's adjusted score (after "wrong?" flags) reaches the ranking cutoff (Settings, Ranking and LLM, default 50).
- Leads are ranked by lead score: the adjusted fit weighted by service priority, region, team size, source and freshness. The weights and rank rules order leads but never move one across the cutoff, which tests the adjusted fit alone.
- Leads below the cutoff, disqualified by the LLM or passing no service stay `new` with that reason.
- Re-qualify queues a fresh fit at the head of the line. On one lead it is not held by facts. Re-qualify on a service skips companies that have no fit for the service and still wait for facts, and says how many.
- A company named only by its domain, from any source, takes the name from its home page.

### Manual source

The Manual source is always there and always on: it is never deleted, has no switch or Run now, and never runs on a schedule. Open its row in Settings, Sources for its weight, Add company, Add many and Recent adds.

- Add company takes one domain, normalised like any source's (a URL such as `https://www.example.com/about` becomes `example.com`).
- It skips the source filters but not the domain blocklist.
- It refuses a domain willy already has, saying which source found it and when, with a link to its lead.
- Add many takes up to 500 domains or URLs at once: pasted one per line or separated by commas, spaces or semicolons, or read from a `.txt` or `.csv` file. From a CSV it takes the column with the most domains or URLs below the first row (the first such column on a tie), else the first column. More than 500 entries, or an entry longer than 2048 characters, is refused.
- Each entry of Add many is normalised and checked like a single add; entries that name the same domain count once. Before sending, it previews how many entries are valid and which are invalid and why. After, it lists each entry's outcome: added, already found (with the source, the date and a link to its lead), on the blocklist, or invalid. One refused entry never stops the rest.
- Recent adds lists each add, single or from Add many, with who made it and the outcome. An invalid entry is never recorded.
- A single add's jobs, a Refresh signals included, run at Re-qualify's priority until the first fits are queued or the lead leaves the prospects (contacted, disqualified or do not contact). A Re-qualify you click still goes first.
- Companies from Add many queue at the normal priority of a newly found company, so a large batch never holds up Re-qualify.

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

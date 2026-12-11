# Drafting with your assistant

willy does not write outreach itself. Your own assistant (Claude Code, for example) reads willy over MCP and saves its drafts back; you review every draft on the lead page before sending it.

- Endpoint: `<api>/mcp` (`http://127.0.0.1:8787/mcp` by default), stateless Streamable HTTP.
- It answers only to a personal MCP token. A missing, unknown or revoked token is 401, and a dashboard session cookie does not open `/mcp`.
- Each token may make 120 tool calls a minute.

## Set up

1. In Settings, Account, MCP tokens, create a token and copy it; it is shown once.
   - It acts as you, and its name is recorded as the "via" on everything it saves. Revoke it there when you stop using it.
   - Besides drafts and contacts, a token can edit Who we are, customer profiles and services, and activate or delete services. Keep a permission prompt on `save_services` and `set_service_states` in your assistant.
2. Add willy to Claude Code at user scope, where the token stays in your own config:

   ```sh
   claude mcp add --scope user --transport http willy http://127.0.0.1:8787/mcp --header "Authorization: Bearer <token>"
   ```

   In a project's `.mcp.json`, which is shared and often committed, write `${WILLY_MCP_TOKEN}` instead of the token and set the variable in your shell.
3. Ask your assistant about your leads. It reads the offer once (`get_offer`), picks Ready leads, reads each lead's context and saves drafts for several leads in one call.

The URL's host must be one the API answers to (see [Configuration](operating.md#api-variables)); any other host gets 403 `forbidden_host`, which Claude Code reports as a failed connection.

## What your assistant can do

The server offers 13 tools. The server describes each one's arguments, limits and errors to the assistant itself.

Ready means the leads a person moved to Ready, plus new leads whose best score for an active service is at or above the cutoff. willy never moves a lead's status.

| Tool                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_ready_leads`        | Lists the Ready leads, best score first, as the board's Ready column shows them: each lead with its readiness (every active service with its score, best first, disqualified ones flagged) and the state of its drafts. Filters by search text, source and `cutoff` (0 to 100, default 50).                                                                                                                                                                                             |
| `get_lead_brief`         | Gives the same card, readiness included, for leads you already know, by id or domain, in any state.                                                                                                                                                                                                                                                                                                                                                                                     |
| `get_lead_context`       | Reads what is needed to work on a lead: the company, its contacts and its drafted slots. Long fields are cut, each cut naming the `get_full` call that returns it.                                                                                                                                                                                                                                                                                                                      |
| `get_full`               | Reads the named fields of one lead in full, with no cap: contacts, slots, drafts (every version), fits (the latest fit per active service: score, disqualified and why, a rating per target signal and the rationale, each citing its sources with kind, URL, quote and whether it is flagged) or research (the company's current research brief, markdown with numbered sources, or `null`). Signals and excerpts are being rebuilt: naming one refuses the call with `being_rebuilt`. |
| `get_drafts`             | Reads the current draft of every slot of a lead, or specific versions, optionally with older versions.                                                                                                                                                                                                                                                                                                                                                                                  |
| `get_offer`              | Reads Who we are, the services, the customer profiles and the lead sources.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `get_service_details`    | Reads a service in full, with which fields are frozen.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `save_drafts`            | Saves drafts for several leads in one call. Each save is a new version of its slot.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `save_contacts`          | Adds or edits people at a lead and their URLs.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `set_who_we_are`         | Replaces the Who we are text.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `save_services`          | Creates services or edits their fields.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `set_service_states`     | Activates, deactivates or deletes services.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `save_customer_profiles` | Creates, edits or deletes customer profiles and links them to services.                                                                                                                                                                                                                                                                                                                                                                                                                 |

## Long results

- `get_lead_context` keeps a result under 40,000 characters. Fixed caps come first: 15 contacts and the full text of only the first drafts (six for one lead, two each for several). Past 40,000 characters it cuts further, in order: draft previews, draft text, slots past the sixth of a lead, contacts from the end, then whole leads from the end.
- Every cut is an entry in `truncated`, on the lead or on the result, with `what`, `shown`, `total` and `rest`. `rest` is always a list of the calls that return what was cut, one per lead, such as `[{ "tool": "get_full", "args": { "leadId": "…", "fields": ["drafts"] }, "approxTokens": 5000 }]`. `approxTokens` is the size of that call's result, the field's characters in full divided by four, so the assistant can fetch one field at a time. A cut of whole leads names the `get_lead_context` call for them.
- `get_drafts` returns at most 20 versions; its `versions` entry lists the `get_drafts` call for the next ones, and its `draftIds` entry the `get_full` slots call of each lead whose other slots it could not list. It cuts a draft's text only when that one draft passes 40,000 characters; its `rest` is then the `get_full` call for the lead's drafts, which holds every version whole.
- `get_full` has no cap. A large field can pass the output limit of the assistant's own MCP client, so ask for one field at a time when `approxTokens` is large.

## Contacts

- `get_lead_context` returns a lead's visible contacts with their URLs and its drafted slots with their addressees. `save_contacts` adds or edits people, by `contactId` or, without one, by name; the rules are in [Contacts](pipeline.md#contacts) and [Contacts](dashboard.md#contacts).
- A URL it adds counts as verified and is badged with the token's name. It adds and removes URLs but never replaces the list, and a new contact needs a URL or `knownPersonally: true`.
- A hidden person is refused with `contact_hidden`: ask the user.
- A draft without a `contactId` goes to the current draft's addressee; any contact of the lead may be chosen. A slot's first draft without one is refused with `no_contact`.

# Drafting with your assistant

willy does not write outreach itself. Your own assistant (Claude Code, for example) reads willy over MCP and saves its drafts back; you review every draft on the lead page before sending it.

- Endpoint: `<api>/mcp` (`http://127.0.0.1:8787/mcp` by default), stateless Streamable HTTP.
- It answers only to a personal MCP token. A missing, unknown or revoked token is 401, and a dashboard session cookie does not open `/mcp`.
- Each token may make 120 tool calls a minute.

## Set up

1. In Settings, Account, MCP tokens, create a token and copy it; it is shown once.
   - It acts as you, and its name is recorded as the "via" on everything it saves. Revoke it there when you stop using it.
   - Besides drafts and contacts, a token can edit Who we are, customer profiles and services, and activate services, which makes willy re-score leads on the GPU. Keep a permission prompt on `save_services` and `set_service_states` in your assistant.
2. Add willy to Claude Code at user scope, where the token stays in your own config:

   ```sh
   claude mcp add --scope user --transport http willy http://127.0.0.1:8787/mcp --header "Authorization: Bearer <token>"
   ```

   In a project's `.mcp.json`, which is shared and often committed, write `${WILLY_MCP_TOKEN}` instead of the token and set the variable in your shell.
3. Ask your assistant about your leads. It reads the offer once (`get_offer`), picks Ready leads, reads each lead's context and saves drafts for several leads in one call.

The URL's host must be one the API answers to (see [Configuration](operating.md#api-variables)); any other host gets 403 `forbidden_host`, which Claude Code reports as a failed connection.

## Contacts

- `get_lead_context` returns a lead's visible contacts with their URLs and the suggested slots with their proposed addressees (see [Addressees](pipeline.md#addressees)). `save_contacts` adds or edits up to 10 people, by `contactId` or, without one, by name; the rules are in [Merging](pipeline.md#merging) and [Contacts](dashboard.md#contacts).
- A URL it adds counts as verified and is badged with the token's name. It adds and removes URLs but never replaces the list, and a new contact needs a URL or `knownPersonally: true`.
- A hidden person is refused with `contact_hidden`: ask the user.
- A draft without a `contactId` goes to the current draft's addressee, else the slot's proposed addressee; any contact of the lead may be chosen. With neither, willy answers `no_contact`.

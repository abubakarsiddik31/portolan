---
"@abubakarsiddiik/portolan": patch
"@abubakarsiddiik/sources": minor
"@abubakarsiddiik/runtime": minor
---

Features that reported success without proving it now check what they claim:

- A `url` op with no postcondition (a discovered link) no longer verifies just because the navigation worked. Discovery gives each state marks (its main heading, or a named landmark; a URL template such as `/titles/:id` only once two visits agree), and such an op whose target state has marks must land there: a redirect away from the requested path, such as to sign-in, or another known state fails it. The first capture is checked at once and the page is settled only on a miss, so the `url` tier keeps its latency. Ops with their own postconditions, and states with no marks (as in maps published before this), behave as before.
- A page that looks like an error or not-found page contributes no ops; the crawl records a task saying so.
- Ops compiled from `map record --gaps` runs start in the state of the page they were recorded on. They used to start in `root` and fail with "needs root, found ...".
- A capability added by hand (`source: manual` or `code`) with status `missing` becomes `mapped` once a verified op covers it. An exclusion is kept.
- `map capability add --page` accepts a path (`/titles`) and stores the state it belongs to; an unknown page is refused with the state ids to use. `map record --gaps` also accepts a path in an older ledger.
- `map coverage` says "nothing discovered" or "only 1 control discovered" instead of 100% when the crawl saw next to nothing.
- `doctor` passes its clients check only when a client has an MCP server that runs Portolan for this project: this project's `.mcp.json` or entry in `~/.claude.json`, or a user-wide server. The word "portolan" elsewhere in a config file no longer counts.

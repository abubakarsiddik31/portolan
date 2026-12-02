---
"@abubakarsiddiik/portolan": minor
"@abubakarsiddiik/substrate": minor
"@abubakarsiddiik/sources": minor
"@abubakarsiddiik/server": minor
---

Tell Portolan when a slow page is ready. `--wait-for <css|text=…>` on `map build`, `map update`, `map sync`, `map record` and `doctor --site` (config `waitFor`) names what every ready page shows; a settle waits for it as well as for a quiet page, a page that never shows it is reported, and a selector the page cannot parse fails at once. `--settle-ms` (config `settleMs`) sets the settle budget, 8 s by default. MCP `open_url` takes `wait_for` for its first page, and the MCP runtime uses the config's `settleMs` and `waitFor`. `auth refresh --wait-for <path|css>` sets what signed in looks like and saves it in the recipe. The substrate gains `SubstrateOptions.waitFor`, `CallOptions.waitFor` for `goto`, and `unsettled.waitingFor`.

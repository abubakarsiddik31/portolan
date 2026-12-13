# @abubakarsiddiik/sources

## 0.5.0

### Minor Changes

- af6a448: QA fixes and additions from the 0.5.0 field report on a React single-page app.
  
  A green run can no longer hide skipped or unchanged work. A case whose file came back after a branch switch is restored on sync instead of staying orphaned, `qa sync --prune` removes orphaned cases, and `qa run` lists every matched case it did not run. `qa sync` reports what changed since the last report instead of zeros. `check` and `uncheck` click, so React controlled checkboxes change, and they say so when the app refuses the change. `select` falls back to an option's visible label and names the real options when none matches, instead of "Uncaught". A `press` with no target goes to the focused element. `qa doctor` compares case files with their indexed hash, so indented files no longer warn; warnings exit 0 (`--strict` restores exit 3). `qa init` and the config inherit the top-level `baseUrl`, and doctor warns when the two differ.
  
  Writing cases is quicker: `portolan qa <command> --help` for each command (the `run --json` shape included), `qa run --timeout MS`, and `qa.quietMs` to shorten the wait after every step. Locators gain `name_contains`, text checks gain `"normalize": "text"` (ignore case and line breaks), and a path-only `url` check says when the query would have matched. Cases can set a `viewport` (or `qa.viewport` for all) and take named screenshots with `{ "do": "screenshot", "name": ... }`. Suites can send `before_each` and `after_each` requests, and a browser case may start with request steps in `setup`. `qa coverage` lists map ops and the cases that use them. For CI on a fresh clone, `qa run --trust-committed` trusts the verification `qa verify` writes into a committed case file when its hash still matches (ADR-012a); the default trust stays in the local database.
  
  Maps stop baking data into names. "All 122" is op `all`, and three or more record pages that differ only in one hyphenated path segment fold into one state (`/page/:slug`) and one `open_page` op with a `slug` parameter; a map update retires the old per-record ops once the new one verifies. Discard, clear, reset, purge, erase and wipe join the destructive rules ("Clear filters" and "Reset zoom" stay safe), and a recorded click on a destructive control is never mapped as a read, even when its first click only opens a confirm. Coverage says what its percentage leaves out, a `disabled_by_design` policy rule marks controls that are disabled on purpose, `map auto` ends with the unavailable controls, and the next-step hint names `--verify-writes` when that is the fix.

### Patch Changes

- Updated dependencies [af6a448]
  - @abubakarsiddiik/substrate@0.6.0
  - @abubakarsiddiik/protocol@0.4.0

## 0.4.0

### Minor Changes

- e90ebe7: Features that reported success without proving it now check what they claim:
  
  - A `url` op with no postcondition (a discovered link) no longer verifies just because the navigation worked. Discovery gives each state marks (its main heading, or a named landmark; a URL template such as `/titles/:id` only once two visits agree), and such an op whose target state has marks must land there: a redirect away from the requested path, such as to sign-in, or another known state fails it. The first capture is checked at once and the page is settled only on a miss, so the `url` tier keeps its latency. Ops with their own postconditions, and states with no marks (as in maps published before this), behave as before.
  - A page that looks like an error or not-found page contributes no ops; the crawl records a task saying so.
  - Ops compiled from `map record --gaps` runs start in the state of the page they were recorded on. They used to start in `root` and fail with "needs root, found ...".
  - A capability added by hand (`source: manual` or `code`) with status `missing` becomes `mapped` once a verified op covers it. An exclusion is kept.
  - `map capability add --page` accepts a path (`/titles`) and stores the state it belongs to; an unknown page is refused with the state ids to use. `map record --gaps` also accepts a path in an older ledger.
  - `map coverage` says "nothing discovered" or "only 1 control discovered" instead of 100% when the crawl saw next to nothing.
  - `doctor` passes its clients check only when a client has an MCP server that runs Portolan for this project: this project's `.mcp.json` or entry in `~/.claude.json`, or a user-wide server. The word "portolan" elsewhere in a config file no longer counts.
- 84fdf37: Removed features that returned empty or misleading results, so a failure is no longer mistaken for a finished step:
  
  - `map build --explore` is gone. It clicked buttons the crawl already listed, so with nothing discovered it found nothing, and it could click a write such as "New" or "Create". Use `map record --gaps` to click missing controls, and `--routes`/`--url` for pages only a button reaches. `discoverDom` no longer takes `explore`.
  - `portolan compile` is gone. Compile traces with `map build --traces-dir <dir> --verify --publish`, which takes `--params`, `--outcome-checks` and `--verify-writes`. It differs in two ways: it builds the site's map instead of extending a `--map` file you name, and it does not capture a url op's post-state from the live page, so verification proves those ops. The `runCompile` export is removed.
  - `portolan bench` is gone: it only ran from a source checkout. Use the bench package scripts there. The `runBench` export is removed.
  - `doctor` no longer warns about model providers: no command uses one.
  - `auth login` without a terminal no longer treats a URL change as a finished sign-in, which saved an empty session when the start URL redirected to the sign-in page. It needs `--wait-for <path|css>`, or `--fill`/`--script` to sign in unattended.
  - `map capability add --kind link --target` is gone. Links come from the crawl; add an unreached route with `map build --routes` or `--url`.
- 19b6b75: Tell Portolan when a slow page is ready. `--wait-for <css|text=…>` on `map build`, `map update`, `map sync`, `map record` and `doctor --site` (config `waitFor`) names what every ready page shows; a settle waits for it as well as for a quiet page, a page that never shows it is reported, and a selector the page cannot parse fails at once. `--settle-ms` (config `settleMs`) sets the settle budget, 8 s by default. MCP `open_url` takes `wait_for` for its first page, and the MCP runtime uses the config's `settleMs` and `waitFor`. `auth refresh --wait-for <path|css>` sets what signed in looks like and saves it in the recipe. The substrate gains `SubstrateOptions.waitFor`, `CallOptions.waitFor` for `goto`, and `unsettled.waitingFor`.

### Patch Changes

- a8b64b2: Pages are captured once they have loaded, not while they show a spinner. Settle now waits until no request the page renders from is in flight, as well as for the page to stop changing: a token refresh or a list call that takes longer than 750ms no longer gets the loading state captured as the page. Only requests the navigation or action caused count, so polls, long polls, event streams and third-party scripts do not hold it. This fixes empty crawls (`marks: []`, no controls), `map record --gaps` reporting `not_found`, MCP `view` returning 0 affordances, and the intermittent `no field "Email"` on `auth login --fill` against single-page apps.
  
  When a page still shows no controls, Portolan says why: still loading (with the requests it waited on), ended on a sign-in page, or controls in the DOM that the accessibility tree does not show. `map build` prints it per page, `map record` adds it to `not_found`, and MCP `view` adds a `no affordances:` line. The engine gains an optional `pending()` method and captures report a `clickable` count.
  
  A failed verification now says why each implementation failed (for example `ui: step 0: locator did not resolve`) instead of only `every impl failed`.
- 39b99aa: `map record --gaps` decides whether a control writes by what its click sends, not by its label, and never writes to a shared environment by accident. It clicks in a browser that refuses any write the click causes (anything but GET, HEAD, OPTIONS and GraphQL queries to a GraphQL endpoint), from the click until a new document loads, so a save the page sends as it unloads, or a debounced one, is caught too. Page loads run as normal, and the page's own token refresh is let through, so the session holds. Telemetry beacons and other hosts' requests are refused without counting as the control's write, and service workers are blocked so they cannot carry a write past the guard. A control that tries to send one is reported as `write  sends POST /api/titles`, nothing reaches the server, and the capability is excluded as a write with the command to opt in. A button that opens a dialog or filters a list is recorded, where before a label such as "Add" or "Invite" was skipped. Icon-only controls are clicked the same way. Controls matching a destructive, cost, billing or session rule are still not clicked until opted in.
  
  `portolan policy allow-write --site <site> <label or capability id...>` opts controls in. The opt-ins are stored as `writes` in `policies/<site>.json`, and `record --gaps` then records them with the guard paused, in the same browser and session (a second browser would race a rotating refresh token). It refuses to create a policy file, which would start with no allowed hosts; run `init --url` first. A rebuild keeps a write exclusion until the control is opted in. `--writes` still opts every control in.
  
  The engine's `readOnly` option gains an `"actions"` mode (refuse only what an action causes), refused writes are kept for `drainBlocked()` / `Substrate.blockedWrites()`, and GraphQL queries pass in either read-only mode.
- Updated dependencies [1065030]
- Updated dependencies [9dd21f9]
- Updated dependencies [a8b64b2]
- Updated dependencies [19b6b75]
- Updated dependencies [39b99aa]
  - @abubakarsiddiik/substrate@0.5.0

## 0.3.1

### Patch Changes

- Updated dependencies [e98c305]
  - @abubakarsiddiik/substrate@0.4.0

## 0.3.0

### Minor Changes

- 49b8cc6: `map build` records the backend's endpoints. While it crawls, the API calls each page makes are grouped into endpoints (method and path with ids as `{id}`, query parameters, body and response keys, statuses, the pages that call them, whether they were authenticated) and written to `endpoints.json`. `map status` shows how many an op's `http` impl reaches and how many writes no op reaches, so a part of the backend no button exposed is a visible gap.
- ed7603d: Ops keep their context. A recorded or discovered op used to be "click Save" with no sign of which page, which panel or which record, so an agent could not tell two `delete` buttons apart or know what a call would change. An op now has an optional `context` (the goal it was recorded for, the page, the named panel, the row it acts on, and what happened when it ran: the API calls and the messages shown). Discovery reads it from the page's structure, and the same label in two panels is now two capabilities instead of one. The compiler keeps the run's story, and a summary that would say only "Recorded: click Save." becomes the goal. `open_site` and the tool descriptions show it, and `map lint` warns about a bare parameterless `ui` op. Also fixes an `http` op compiled from a recording dropping its `auth`.
- 49e7811: Pages carry their visual context. Icon-only controls are named by their icon, `view` says when a page has images or charts, and a new `screenshot` tool shows them.
  
  - **Icon-only controls.** Chrome drops `aria-hidden` icons from the accessibility tree, so an unlabeled pencil, trash or kebab button had no name. Discovery skipped it and `view` showed `(unnamed)`. The snapshot now reads the icon from the DOM: an SVG `<title>`, a sprite `<use href="#icon-x">`, an icon-set class (`lucide-trash-2`, `fa-pencil`), a Material UI dev build's `data-testid="DeleteIcon"`, a Material ligature, or the image file name, with build hashes and variant numbers removed. The result is a guess, so it is kept in a new `icon` field and never replaces the accessible name. `view` shows `button [icon: trash]`, discovery records the control as `[icon: trash]`, and recorded clicks compile to an `icon` locator (`{ role, icon, ordinal }`). Before, they compiled to an empty `name`, which the map schema rejects.
  - **Safety.** `--explore` never clicks an icon-only control, and `map record --gaps` skips one unless `--writes` is passed. The default rules classify icon labels: `trash`, `bin` and `eraser` are destructive, `power` ends the session, and `close`, `x` and `menu` are page chrome.
  - **`view` shows images and charts.** After the controls, one line names the images that have text. It also counts images without text (larger than 32px), visible `<canvas>` elements and chart-sized `<svg>` drawings. Chart libraries draw these `aria-hidden` or on a canvas, so the accessibility tree has no trace of them: `images: "Revenue by month"; 2 without text, 1 canvas, 3 svg drawings - call screenshot to see them`. JSON output gets `content` and `icon`. With `max_tokens`, the line takes at most 15% of the budget.
  - **`screenshot` tool.** It returns a PNG of the visible page in CSS pixels. Pixels cannot be redacted. The scope's trace records that a screenshot was taken (`kind: "screenshot"`), never the image.
  - **`open_site` groups ops by page.** Each page line shows the state id, the URL and the page heading.
  
  **After upgrading:**
  - The next crawl adds icon-only controls to the capability ledger as `missing`, so coverage can drop until they are mapped or excluded.
  - A map that contains an `icon` locator needs this version of the server to load.

### Patch Changes

- 1944c88: `map build` says when the crawl stopped at `--max-pages` or the op limit with pages still queued, and records it in `draft.json`. When nothing verifies, the error lists each op's failure reason.
- 96ed037: A layout control that sits in a landmark on three or more pages (account menu, "Back to workspace") is one capability with `pages`, and its op is valid from all of them. Data in a control's name is templated (`Active {count}`, `Delete {email}`), so filter tabs and row actions are one entry each. `--no-dedupe` keeps the per-page entries. `--strict`, `--allow-cost` and `--no-dedupe` no longer swallow the next argument.
- c922276: Count only verified ops as mapped in `capabilities.json`. A proposal that fails verification now leaves its trigger `missing` with the failure as the reason, and `--require-complete` checks that result.
- 1692e2e: `map build` proposes postconditions from what a recorded run showed (a changed path or query, a new state, a dialog that appeared), so "verified" means the effect happened, not only that the click did not throw. The `url` check gains an optional `search`, an op can set `no_post`, a `ui` op with no postcondition gets an `add_postcondition` task, and `--require-post` refuses to verify it.
- fc8094f: `map build` keeps what it learned:
  - `--traces-dir` is read alongside `--url`.
  - A traces-only build, or a crawl that never reached a page, no longer marks that page's capabilities `stale`. A trace op that covers a missing capability now marks it mapped.
  - When nothing verifies, `draft.json` and `tasks.json` are written first so the `did not verify` reasons survive.
- d90680a: `portolan map sync --since <git-ref>` keeps a map in step with the code: it maps the changed files to the pages they affect (config globs, plus a route table read from source), updates and verifies only those states, repairs an op whose control was renamed to a clearly closest match, and marks one it cannot repair stale. `portolan map coverage --diff <v3|git-ref>` lists new missing, stale and mapped capabilities, exits 1 on `--fail-on` regressions, and writes a pull request comment with `--markdown`. The guide has a GitHub Actions recipe.
- 05435df: Exclusion rules move into `policies/<site>.json` as categorized `rules`, matched on a control's label and/or the request its recorded run fired. Excluded capabilities carry a generated `category: reason`, a notifications bell and a trailing `?` are no longer excluded, and an op whose run fired a `cost` or `destructive` request is held back from verification unless `--allow-cost` is passed. `portolan policy allow --site x host` edits the allow list, and a build that was blocked prints the hosts to allow.
- 71f3e62: This release adds `map sync`, `map status`, `map record --gaps`, `policy allow`, `auth refresh` and unattended sign-in, and in QA `expect_failure` and waiting checks, so the CLI and QA move to a new minor version.
  
  A path segment like `p_101`, `ord_1` or `usr_9f3a` is now an id, so `/p/p_101` and `/p/p_102` are one state and one parameterized op. Every flag the CLI reads as a boolean (`--dry-run`, `--all`, `--allow-unverified`, `--changed`, `--mcp`, `--include-quarantined` were missing) no longer swallows the next argument.
- bc409a2: Discovery reaches routes that links do not. `--url` can be repeated to crawl several entry points in one build, `--routes <file>` and `--routes-from react-router|next|sveltekit` read the route table (static routes are crawled, and the ones nothing reached are listed), and `--explore` clicks buttons that policy allows to find routes only a button leads to, recording each as a navigation op.
- 282b1c5: `portolan map record --gaps` records a one-click run for every missing button without an agent loop, writing traces tagged with the capability id. A build then covers exactly that capability, so matching no longer depends on a label two pages may share. `open_url` and `fallback_begin` accept an optional `capability` for the same link.
- b37ec2f: Staleness is scoped to what a run observed. Capabilities carry `last_seen` and `last_verified`; a control gone from a page the crawl reached is `removed`, and `stale` is kept for an op that used to verify and now fails. `map update --state <id>` re-crawls and re-verifies only that state, `map coverage --older-than 7d` lists what nothing has seen lately, and `discoverDom` accepts several entry points.
- 3e3e5f2: A recorded `ui` step whose control name carries data (`Active 1`, `Delete a@x.com`) is located by a `name_re` pattern instead of the recorded text, so the op keeps working when the count or the row changes.
- 3eebde3: A control that is disabled everywhere the crawl saw it is recorded as `unavailable` with a precondition, not `missing`. `map coverage` lists these separately, and `--require-complete` ignores them unless `--strict` is passed.
- Updated dependencies [49b8cc6]
- Updated dependencies [730069f]
- Updated dependencies [1692e2e]
- Updated dependencies [9862d0a]
- Updated dependencies [ed7603d]
- Updated dependencies [49e7811]
- Updated dependencies [05435df]
- Updated dependencies [71f3e62]
- Updated dependencies [3e3e5f2]
- Updated dependencies [fe40c0f]
- Updated dependencies [76fa18a]
  - @abubakarsiddiik/substrate@0.3.0
  - @abubakarsiddiik/protocol@0.3.0

## 0.2.5

### Patch Changes

- Updated dependencies [af07fa8]
  - @abubakarsiddiik/substrate@0.2.1

## 0.2.4

### Patch Changes

- Updated dependencies [b724e84]
  - @abubakarsiddiik/substrate@0.2.0

## 0.2.3

### Patch Changes

- Updated dependencies [87d27fd]
  - @abubakarsiddiik/substrate@0.1.2

## 0.2.2

### Patch Changes

- Updated dependencies [af649af]
  - @abubakarsiddiik/protocol@0.2.1

## 0.2.1

### Patch Changes

- Updated dependencies [ee738c0]
  - @abubakarsiddiik/substrate@0.1.1

## 0.2.0

### Minor Changes

- 099fe69: Add DOM-first map discovery and `portolan map build` / `map update`.
  
  - `@abubakarsiddiik/sources` discovers pages, links, and forms from the live DOM
    (states, `url` read ops, and typed form ops), and writes `draft.json` plus
    `tasks.json` next to the map versions.
  - `portolan map build --url ... [--start <cmd>] --verify --publish` discovers,
    verifies, and publishes; `portolan map update` refreshes an existing map and
    keeps ops discovery did not see.
  - `compiler` can bootstrap candidates from traces with no base map, and honours
    proposed names and summaries instead of dropping them.
  - `server` adds `open_url`: a mapless explore session that records a trace, and
    persists fallback and explore traces in the shipped stdio and HTTP servers.
  - Map states may be URL-only (no marks), which is what discovery can prove.
  - `map build/update` writes a `capabilities.json` ledger of every observed link,
    form, and button, reports coverage, and `--require-complete` refuses to publish
    while any capability is missing. `map coverage` and `map capability add|set`
    make the ledger the repeatable work queue for a coding agent.
  - `portolan auth login` saves a signed-in Playwright storage state; `--storage-state`
    (or `storageState` / `PORTOLAN_STORAGE_STATE`) lets discovery, verification,
    compilation, and the MCP runtime reach authenticated pages without Portolan ever
    seeing the password.

### Patch Changes

- Updated dependencies [099fe69]
  - @abubakarsiddiik/protocol@0.2.0

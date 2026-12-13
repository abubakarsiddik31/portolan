# @abubakarsiddiik/protocol

## 0.4.0

### Minor Changes

- af6a448: QA fixes and additions from the 0.5.0 field report on a React single-page app.
  
  A green run can no longer hide skipped or unchanged work. A case whose file came back after a branch switch is restored on sync instead of staying orphaned, `qa sync --prune` removes orphaned cases, and `qa run` lists every matched case it did not run. `qa sync` reports what changed since the last report instead of zeros. `check` and `uncheck` click, so React controlled checkboxes change, and they say so when the app refuses the change. `select` falls back to an option's visible label and names the real options when none matches, instead of "Uncaught". A `press` with no target goes to the focused element. `qa doctor` compares case files with their indexed hash, so indented files no longer warn; warnings exit 0 (`--strict` restores exit 3). `qa init` and the config inherit the top-level `baseUrl`, and doctor warns when the two differ.
  
  Writing cases is quicker: `portolan qa <command> --help` for each command (the `run --json` shape included), `qa run --timeout MS`, and `qa.quietMs` to shorten the wait after every step. Locators gain `name_contains`, text checks gain `"normalize": "text"` (ignore case and line breaks), and a path-only `url` check says when the query would have matched. Cases can set a `viewport` (or `qa.viewport` for all) and take named screenshots with `{ "do": "screenshot", "name": ... }`. Suites can send `before_each` and `after_each` requests, and a browser case may start with request steps in `setup`. `qa coverage` lists map ops and the cases that use them. For CI on a fresh clone, `qa run --trust-committed` trusts the verification `qa verify` writes into a committed case file when its hash still matches (ADR-012a); the default trust stays in the local database.
  
  Maps stop baking data into names. "All 122" is op `all`, and three or more record pages that differ only in one hyphenated path segment fold into one state (`/page/:slug`) and one `open_page` op with a `slug` parameter; a map update retires the old per-record ops once the new one verifies. Discard, clear, reset, purge, erase and wipe join the destructive rules ("Clear filters" and "Reset zoom" stay safe), and a recorded click on a destructive control is never mapped as a read, even when its first click only opens a confirm. Coverage says what its percentage leaves out, a `disabled_by_design` policy rule marks controls that are disabled on purpose, `map auto` ends with the unavailable controls, and the next-step hint names `--verify-writes` when that is the fix.

## 0.3.0

### Minor Changes

- 730069f: An `http` op can now authenticate the way the site's own frontend does. The impl takes an optional `auth` that points at where the page keeps its token (`localStorage`, `sessionStorage` or a cookie, with an optional JSON path), so a write to an API on another origin sends `Authorization: Bearer ...` instead of failing with 401. The map stores the location, never the token, and the op fails with `auth_missing` when the token is gone. `map build` records the location from the requests it captures.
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

- 1692e2e: `map build` proposes postconditions from what a recorded run showed (a changed path or query, a new state, a dialog that appeared), so "verified" means the effect happened, not only that the click did not throw. The `url` check gains an optional `search`, an op can set `no_post`, a `ui` op with no postcondition gets an `add_postcondition` task, and `--require-post` refuses to verify it.
- 71f3e62: This release adds `map sync`, `map status`, `map record --gaps`, `policy allow`, `auth refresh` and unattended sign-in, and in QA `expect_failure` and waiting checks, so the CLI and QA move to a new minor version.
  
  A path segment like `p_101`, `ord_1` or `usr_9f3a` is now an id, so `/p/p_101` and `/p/p_102` are one state and one parameterized op. Every flag the CLI reads as a boolean (`--dry-run`, `--all`, `--allow-unverified`, `--changed`, `--mcp`, `--include-quarantined` were missing) no longer swallows the next argument.
- 3e3e5f2: A recorded `ui` step whose control name carries data (`Active 1`, `Delete a@x.com`) is located by a `name_re` pattern instead of the recorded text, so the op keeps working when the count or the row changes.

## 0.2.1

### Patch Changes

- af649af: Keep every project file Portolan creates under `.portolan/`, with committed
  artifacts and an ignored `state/` directory in one place. Add
  `.portolan/config.json` discovery with a legacy `portolan.config.json`
  fallback, `portolan migrate`, and `.mcp.json` opt-in wiring for QA.
  
  Also fix `portolan --version`, `qa --help`, failed `absent` check details,
  `qa doctor` hints, and the missing-suite message.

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

## 0.1.0

### Minor Changes

- 05f2358: Initial public alpha: the map protocol, model port, browser substrate,
  compiler, op runtime, HTTP/MCP server, skill exporter, and the `portolan`
  command.

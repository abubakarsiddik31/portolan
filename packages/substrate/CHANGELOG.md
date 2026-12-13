# @abubakarsiddiik/substrate

## 0.6.0

### Minor Changes

- af6a448: QA fixes and additions from the 0.5.0 field report on a React single-page app.
  
  A green run can no longer hide skipped or unchanged work. A case whose file came back after a branch switch is restored on sync instead of staying orphaned, `qa sync --prune` removes orphaned cases, and `qa run` lists every matched case it did not run. `qa sync` reports what changed since the last report instead of zeros. `check` and `uncheck` click, so React controlled checkboxes change, and they say so when the app refuses the change. `select` falls back to an option's visible label and names the real options when none matches, instead of "Uncaught". A `press` with no target goes to the focused element. `qa doctor` compares case files with their indexed hash, so indented files no longer warn; warnings exit 0 (`--strict` restores exit 3). `qa init` and the config inherit the top-level `baseUrl`, and doctor warns when the two differ.
  
  Writing cases is quicker: `portolan qa <command> --help` for each command (the `run --json` shape included), `qa run --timeout MS`, and `qa.quietMs` to shorten the wait after every step. Locators gain `name_contains`, text checks gain `"normalize": "text"` (ignore case and line breaks), and a path-only `url` check says when the query would have matched. Cases can set a `viewport` (or `qa.viewport` for all) and take named screenshots with `{ "do": "screenshot", "name": ... }`. Suites can send `before_each` and `after_each` requests, and a browser case may start with request steps in `setup`. `qa coverage` lists map ops and the cases that use them. For CI on a fresh clone, `qa run --trust-committed` trusts the verification `qa verify` writes into a committed case file when its hash still matches (ADR-012a); the default trust stays in the local database.
  
  Maps stop baking data into names. "All 122" is op `all`, and three or more record pages that differ only in one hyphenated path segment fold into one state (`/page/:slug`) and one `open_page` op with a `slug` parameter; a map update retires the old per-record ops once the new one verifies. Discard, clear, reset, purge, erase and wipe join the destructive rules ("Clear filters" and "Reset zoom" stay safe), and a recorded click on a destructive control is never mapped as a read, even when its first click only opens a confirm. Coverage says what its percentage leaves out, a `disabled_by_design` policy rule marks controls that are disabled on purpose, `map auto` ends with the unavailable controls, and the next-step hint names `--verify-writes` when that is the fix.

## 0.5.0

### Minor Changes

- 1065030: `view` no longer returns an empty page when the accessibility tree hides the app. This is what an app looks like when a closed modal leaves `aria-hidden` on its root (#190). The snapshot reads controls from the DOM when the tree has none, or when most clickable elements sit under an `aria-hidden` or `inert` ancestor (a cookie banner outside the root no longer blocks it). It does not do this while a visible dialog or progress bar shows the app is hiding the rest on purpose. Roles come from `role` or the tag. Names follow the accessible-name order (`aria-labelledby`, `aria-label`, `<label>`, visible text, then `title`), so a locator recorded now still matches once the tree can see the control. A wrapper with a listener around other controls is left out. These controls are marked `dom: true` (`[dom]` in `view`), `domFallback` names what hides them (`aria-hidden on #__next`), and they act like any other ref.
  
  Names drop zero-width spaces, word joiners and direction marks, and locators are compared with the same cleaning, so maps recorded with them keep matching. Joiners that Persian, Indic scripts and emoji need are kept.
- 9dd21f9: Sessions stay signed in through a whole build, against apps whose refresh token is single-use:
  
  - A browser closing while a token refresh is in flight waits for it to land before saving the session. Saving earlier kept a token the server had already spent, and the next run, `map record --gaps` after `map build` for one, started signed out.
  - `auth login` with a recipe reloads the signed-in page once to see whether the app rotates its HttpOnly refresh cookie, and records `rotating: true` in the recipe when it does. `map build` then verifies one browser at a time, since parallel browsers from one saved session spend each other's token.
  - A crawl, `record --gaps`, a verification run and an MCP session that land on the sign-in form sign in again from the recipe, once per browser. It is the form's fields, not the path, that trigger it. The substrate takes this as a `relogin` option, and `verifyOp` as a `relogin` factory.
  - `auth login --wait-for` is kept in the recipe, so `auth refresh` and a sign-in mid-run wait for the same signed-in page.
  - A browser saves the session back whenever its page settles with changed cookies (`Engine.persistSession`), so a long MCP session keeps a rotated token, and `http` ops run without a page save the cookies a response sets (`sessionTransport` `onCookies`).
- a8b64b2: Pages are captured once they have loaded, not while they show a spinner. Settle now waits until no request the page renders from is in flight, as well as for the page to stop changing: a token refresh or a list call that takes longer than 750ms no longer gets the loading state captured as the page. Only requests the navigation or action caused count, so polls, long polls, event streams and third-party scripts do not hold it. This fixes empty crawls (`marks: []`, no controls), `map record --gaps` reporting `not_found`, MCP `view` returning 0 affordances, and the intermittent `no field "Email"` on `auth login --fill` against single-page apps.
  
  When a page still shows no controls, Portolan says why: still loading (with the requests it waited on), ended on a sign-in page, or controls in the DOM that the accessibility tree does not show. `map build` prints it per page, `map record` adds it to `not_found`, and MCP `view` adds a `no affordances:` line. The engine gains an optional `pending()` method and captures report a `clickable` count.
  
  A failed verification now says why each implementation failed (for example `ui: step 0: locator did not resolve`) instead of only `every impl failed`.
- 19b6b75: Tell Portolan when a slow page is ready. `--wait-for <css|text=…>` on `map build`, `map update`, `map sync`, `map record` and `doctor --site` (config `waitFor`) names what every ready page shows; a settle waits for it as well as for a quiet page, a page that never shows it is reported, and a selector the page cannot parse fails at once. `--settle-ms` (config `settleMs`) sets the settle budget, 8 s by default. MCP `open_url` takes `wait_for` for its first page, and the MCP runtime uses the config's `settleMs` and `waitFor`. `auth refresh --wait-for <path|css>` sets what signed in looks like and saves it in the recipe. The substrate gains `SubstrateOptions.waitFor`, `CallOptions.waitFor` for `goto`, and `unsettled.waitingFor`.
- 39b99aa: `map record --gaps` decides whether a control writes by what its click sends, not by its label, and never writes to a shared environment by accident. It clicks in a browser that refuses any write the click causes (anything but GET, HEAD, OPTIONS and GraphQL queries to a GraphQL endpoint), from the click until a new document loads, so a save the page sends as it unloads, or a debounced one, is caught too. Page loads run as normal, and the page's own token refresh is let through, so the session holds. Telemetry beacons and other hosts' requests are refused without counting as the control's write, and service workers are blocked so they cannot carry a write past the guard. A control that tries to send one is reported as `write  sends POST /api/titles`, nothing reaches the server, and the capability is excluded as a write with the command to opt in. A button that opens a dialog or filters a list is recorded, where before a label such as "Add" or "Invite" was skipped. Icon-only controls are clicked the same way. Controls matching a destructive, cost, billing or session rule are still not clicked until opted in.
  
  `portolan policy allow-write --site <site> <label or capability id...>` opts controls in. The opt-ins are stored as `writes` in `policies/<site>.json`, and `record --gaps` then records them with the guard paused, in the same browser and session (a second browser would race a rotating refresh token). It refuses to create a policy file, which would start with no allowed hosts; run `init --url` first. A rebuild keeps a write exclusion until the control is opted in. `--writes` still opts every control in.
  
  The engine's `readOnly` option gains an `"actions"` mode (refuse only what an action causes), refused writes are kept for `drainBlocked()` / `Substrate.blockedWrites()`, and GraphQL queries pass in either read-only mode.

## 0.4.0

### Minor Changes

- e98c305: Sessions survive apps that rotate their refresh token. A browser opened from a `--storage-state` file now merges its session back into that file when it closes, so the next run is still signed in. A cookie the browser dropped keeps its saved value, so a run that signs out cannot wipe a working session.
  
  `auth login` no longer saves an empty session when the start URL redirects to a sign-in page. In a terminal it asks you to press Enter once signed in, `--wait-for <path|selector>` says what signed in looks like, and a session with no cookies and no localStorage is refused. When a `map build` crawl finds nothing, it says where the crawl landed and the first task it recorded, and `init` without `--url` prints how to allow your app's host.

## 0.3.0

### Minor Changes

- 49b8cc6: `map build` records the backend's endpoints. While it crawls, the API calls each page makes are grouped into endpoints (method and path with ids as `{id}`, query parameters, body and response keys, statuses, the pages that call them, whether they were authenticated) and written to `endpoints.json`. `map status` shows how many an op's `http` impl reaches and how many writes no op reaches, so a part of the backend no button exposed is a visible gap.
- 730069f: An `http` op can now authenticate the way the site's own frontend does. The impl takes an optional `auth` that points at where the page keeps its token (`localStorage`, `sessionStorage` or a cookie, with an optional JSON path), so a write to an API on another origin sends `Authorization: Bearer ...` instead of failing with 401. The map stores the location, never the token, and the op fails with `auth_missing` when the token is gone. `map build` records the location from the requests it captures.
- 49e7811: Pages carry their visual context. Icon-only controls are named by their icon, `view` says when a page has images or charts, and a new `screenshot` tool shows them.
  
  - **Icon-only controls.** Chrome drops `aria-hidden` icons from the accessibility tree, so an unlabeled pencil, trash or kebab button had no name. Discovery skipped it and `view` showed `(unnamed)`. The snapshot now reads the icon from the DOM: an SVG `<title>`, a sprite `<use href="#icon-x">`, an icon-set class (`lucide-trash-2`, `fa-pencil`), a Material UI dev build's `data-testid="DeleteIcon"`, a Material ligature, or the image file name, with build hashes and variant numbers removed. The result is a guess, so it is kept in a new `icon` field and never replaces the accessible name. `view` shows `button [icon: trash]`, discovery records the control as `[icon: trash]`, and recorded clicks compile to an `icon` locator (`{ role, icon, ordinal }`). Before, they compiled to an empty `name`, which the map schema rejects.
  - **Safety.** `--explore` never clicks an icon-only control, and `map record --gaps` skips one unless `--writes` is passed. The default rules classify icon labels: `trash`, `bin` and `eraser` are destructive, `power` ends the session, and `close`, `x` and `menu` are page chrome.
  - **`view` shows images and charts.** After the controls, one line names the images that have text. It also counts images without text (larger than 32px), visible `<canvas>` elements and chart-sized `<svg>` drawings. Chart libraries draw these `aria-hidden` or on a canvas, so the accessibility tree has no trace of them: `images: "Revenue by month"; 2 without text, 1 canvas, 3 svg drawings - call screenshot to see them`. JSON output gets `content` and `icon`. With `max_tokens`, the line takes at most 15% of the budget.
  - **`screenshot` tool.** It returns a PNG of the visible page in CSS pixels. Pixels cannot be redacted. The scope's trace records that a screenshot was taken (`kind: "screenshot"`), never the image.
  - **`open_site` groups ops by page.** Each page line shows the state id, the URL and the page heading.
  
  **After upgrading:**
  - The next crawl adds icon-only controls to the capability ledger as `missing`, so coverage can drop until they are mapped or excluded.
  - A map that contains an `icon` locator needs this version of the server to load.
- 76fa18a: `portolan mcp --watch` lets a person watch the agent work. Chrome opens as a visible window on a live timeline at `http://127.0.0.1:4300` that lists every tool call with its arguments, result or typed error, and duration, and mirrors the agent's page as a screencast. Each session opens its own window in that Chrome, which stays open until the server exits. `--headless` keeps Chrome hidden, `--watch-port` picks the port, and `PORTOLAN_WATCH=1` turns it on from an MCP client's `env`. Typed passwords and credential-shaped text are redacted before they reach the timeline, and it answers on loopback only.

### Patch Changes

- 9862d0a: Verification no longer launches a Chrome per run. `verifyOp` opens one browser and an isolated context per run, and `map build` shares a single browser across every op it verifies, so a build stops spawning dozens of Chrome processes.
- 05435df: Exclusion rules move into `policies/<site>.json` as categorized `rules`, matched on a control's label and/or the request its recorded run fired. Excluded capabilities carry a generated `category: reason`, a notifications bell and a trailing `?` are no longer excluded, and an op whose run fired a `cost` or `destructive` request is held back from verification unless `--allow-cost` is passed. `portolan policy allow --site x host` edits the allow list, and a build that was blocked prints the hosts to allow.
- fe40c0f: `portolan auth login` can sign in without a person: `--fill "textbox:Label=ENV_VAR"` and `--submit` (or `--script file.mjs`) replay a headless sign-in from environment variables, and `auth refresh` replays the recipe saved beside the session. A build with that `--storage-state` replaces a session that is about to expire and signs in again once when an op fails because the session lapsed. `auth status` shows the token's expiry.

## 0.2.1

### Patch Changes

- af07fa8: Stop Chrome processes piling up and exhausting memory.
  
  - `open_site` and `open_url` now close the browser of the session they
    replace. Before, each new site left its Chrome running until exit.
  - Idle sessions' browsers are closed after `sessionTtlMs` in `portolan mcp`
    and `portolan serve`, not only their database rows.
  - `portolan mcp` and the QA MCP server exit when the client closes stdin, so
    a client that quits without signalling no longer orphans Chrome.
  - A launch that fails after Chrome starts now closes that Chrome.
  - Chrome starts with extensions, background networking, component updates,
    sync, and audio off.

## 0.2.0

### Minor Changes

- b724e84: Run QA against named environments (dev, qa, prod) with a saved session per
  account, so the agent picks a name and never handles a credential.
  
  - `environments` in `.portolan/config.json`: `baseUrl`, `profiles`, optional
    `loginUrl`, and `writes` (default `false`). Parsed strictly; a typo fails
    instead of leaving prod writable.
  - `portolan auth login --env NAME --profile P` signs in once in a real browser
    and waits for you to confirm, then saves the session outside the repo under
    `~/.portolan/sessions` (`PORTOLAN_HOME`), `0600` in a `0700` directory, written
    atomically. `portolan auth status` lists which profiles have one.
  - `qa_run`, `qa_verify`, `qa_repair`, and `portolan qa run|verify|repair` take
    `env` and `as`. New `qa_environments` tool lists environments and session
    presence, never a path or a credential. A missing session is `auth_missing`
    with the sign-in command in `details.next`.
  - A read-only environment skips non-read cases and the browser aborts
    non-GET/HEAD/OPTIONS requests (`PlaywrightEngine` `readOnly`). A `goto` off
    the environment origin fails, and `${env.QA_*}` values resolve only on it.
  - Fix: a resolved `${env.*}` secret could leak through a failed fill's
    `expected`, a `value` check's `actual`, or evidence. Every resolved value is
    now scrubbed from results, events, evidence, and the database in raw,
    URL-encoded, JSON-escaped, and base64 form.
  - Breaking: `${env.*}` in a case now resolves only `QA_*` variables, and only
    in a step's `value` or `params`, never in `goto`, `contains`, or `pattern`.
  - `auth login` writes the session `0600` from creation instead of `chmod`ing
    afterwards.

## 0.1.2

### Patch Changes

- 87d27fd: Settle client-rendered pages before verifying or resolving `ui` ops, so a
  locator is not read from the empty shell at `domcontentloaded`.
  
  - The verifier navigates a fresh session with `substrate.goto`, which waits for
    quiescence, instead of the engine's early `navigate`.
  - `runUiOp` settles and retries the initial state, step locators, awaited
    states, postconditions, and extraction when the first capture misses, so a
    `call` on a just-navigated page no longer races hydration.

## 0.1.1

### Patch Changes

- ee738c0: Fix QA process hangs, repair on minimal cases, and map coverage on refresh.
  
  - `@abubakarsiddiik/substrate`: `Substrate.close()` closes the underlying
    browser. The QA runner and repair paths already called an optional `close()`;
    without it, every `qa run`, `qa verify`, and `qa repair` printed results and
    then hung with a leaked Chromium process.
  - `@abubakarsiddiik/qa`: rehydrate stored case specs through the schema so
    optional arrays (`setup`, `expect`, `tags`) exist even for rows written from a
    minimal file. `qa repair` no longer fails with "steps is not iterable" on a
    case that omits `setup`. The installed skill also stops telling agents to
    call a nonexistent `qa_doctor` MCP tool and lists the real tool surface.
  - `@abubakarsiddiik/portolan`: `map build/update` keeps a live capability
    `mapped` when the published map already has an op for it, instead of marking
    it missing after a refresh. `qa init` now tells the agent to read the skill.
    The setup prompt and the installed `portolan-map` skill make building and
    syncing the map the goal, cover a codebase-less agent that inventories by
    browsing the live app, and distinguish its own browser (reconnaissance) from
    Portolan-recorded runs (compilable traces).

## 0.1.0

### Minor Changes

- 05f2358: Initial public alpha: the map protocol, model port, browser substrate,
  compiler, op runtime, HTTP/MCP server, skill exporter, and the `portolan`
  command.
- 0f9570f: Add local, agent-first QA: a deterministic test runner with a local SQLite
  store, database-derived verification, MCP tools and CLI commands, and case
  files that compose UI steps and map ops. The substrate gains an optional
  viewport screenshot for evidence.

# @abubakarsiddiik/substrate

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

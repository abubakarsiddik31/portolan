# @abubakarsiddiik/server

## 0.4.1

### Patch Changes

- Updated dependencies [af6a448]
  - @abubakarsiddiik/substrate@0.6.0
  - @abubakarsiddiik/protocol@0.4.0
  - @abubakarsiddiik/runtime@0.3.1

## 0.4.0

### Minor Changes

- 19b6b75: Tell Portolan when a slow page is ready. `--wait-for <css|text=…>` on `map build`, `map update`, `map sync`, `map record` and `doctor --site` (config `waitFor`) names what every ready page shows; a settle waits for it as well as for a quiet page, a page that never shows it is reported, and a selector the page cannot parse fails at once. `--settle-ms` (config `settleMs`) sets the settle budget, 8 s by default. MCP `open_url` takes `wait_for` for its first page, and the MCP runtime uses the config's `settleMs` and `waitFor`. `auth refresh --wait-for <path|css>` sets what signed in looks like and saves it in the recipe. The substrate gains `SubstrateOptions.waitFor`, `CallOptions.waitFor` for `goto`, and `unsettled.waitingFor`.

### Patch Changes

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
- Updated dependencies [e90ebe7]
- Updated dependencies [1065030]
- Updated dependencies [9dd21f9]
- Updated dependencies [a8b64b2]
- Updated dependencies [19b6b75]
- Updated dependencies [39b99aa]
  - @abubakarsiddiik/runtime@0.3.0
  - @abubakarsiddiik/substrate@0.5.0

## 0.3.1

### Patch Changes

- Updated dependencies [e98c305]
  - @abubakarsiddiik/substrate@0.4.0
  - @abubakarsiddiik/runtime@0.2.1

## 0.3.0

### Minor Changes

- 9c8d776: `http` ops run without a browser. When a saved session exists, `call` sends the op's requests from the server with the session's cookies and the bearer token the impl's `auth` points at, so no Chrome is launched and nothing is rendered or settled. The egress policy still applies, and a fresh `auth login` is picked up without a restart. Chrome opens only when the request was never sent (no session, no token in the saved storage, or a blocked URL); a write the site already answered is not retried through a page.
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
- 76fa18a: `portolan mcp --watch` lets a person watch the agent work. Chrome opens as a visible window on a live timeline at `http://127.0.0.1:4300` that lists every tool call with its arguments, result or typed error, and duration, and mirrors the agent's page as a screencast. Each session opens its own window in that Chrome, which stays open until the server exits. `--headless` keeps Chrome hidden, `--watch-port` picks the port, and `PORTOLAN_WATCH=1` turns it on from an MCP client's `env`. Typed passwords and credential-shaped text are redacted before they reach the timeline, and it answers on loopback only.

### Patch Changes

- 2976560: `portolan map status` shows where the mapping loop stands (version, coverage, recorded runs not yet compiled, the last build's failures grouped by reason, auth expiry, and the next command), and every build is journaled to `.portolan/state/builds.jsonl`. `portolan mcp` adds `map_status`, `map_gaps`, `capability_set`, `map_record_gaps`, `map_build` and `map_job`, so an MCP-only client can finish a map; the two that run a browser need `confirm: true`.
- 282b1c5: `portolan map record --gaps` records a one-click run for every missing button without an agent loop, writing traces tagged with the capability id. A build then covers exactly that capability, so matching no longer depends on a label two pages may share. `open_url` and `fallback_begin` accept an optional `capability` for the same link.
- Updated dependencies [49b8cc6]
- Updated dependencies [730069f]
- Updated dependencies [9c8d776]
- Updated dependencies [1692e2e]
- Updated dependencies [9862d0a]
- Updated dependencies [ed7603d]
- Updated dependencies [49e7811]
- Updated dependencies [05435df]
- Updated dependencies [71f3e62]
- Updated dependencies [282b1c5]
- Updated dependencies [3e3e5f2]
- Updated dependencies [fe40c0f]
- Updated dependencies [76fa18a]
  - @abubakarsiddiik/substrate@0.3.0
  - @abubakarsiddiik/protocol@0.3.0
  - @abubakarsiddiik/runtime@0.2.0

## 0.2.5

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
- Updated dependencies [af07fa8]
  - @abubakarsiddiik/substrate@0.2.1
  - @abubakarsiddiik/runtime@0.1.6

## 0.2.4

### Patch Changes

- Updated dependencies [b724e84]
  - @abubakarsiddiik/substrate@0.2.0
  - @abubakarsiddiik/runtime@0.1.5

## 0.2.3

### Patch Changes

- Updated dependencies [87d27fd]
  - @abubakarsiddiik/substrate@0.1.2
  - @abubakarsiddiik/runtime@0.1.4

## 0.2.2

### Patch Changes

- af649af: Keep every project file Portolan creates under `.portolan/`, with committed
  artifacts and an ignored `state/` directory in one place. Add
  `.portolan/config.json` discovery with a legacy `portolan.config.json`
  fallback, `portolan migrate`, and `.mcp.json` opt-in wiring for QA.
  
  Also fix `portolan --version`, `qa --help`, failed `absent` check details,
  `qa doctor` hints, and the missing-suite message.
- Updated dependencies [af649af]
  - @abubakarsiddiik/protocol@0.2.1
  - @abubakarsiddiik/runtime@0.1.3

## 0.2.1

### Patch Changes

- Updated dependencies [ee738c0]
  - @abubakarsiddiik/substrate@0.1.1
  - @abubakarsiddiik/runtime@0.1.2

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
  - @abubakarsiddiik/runtime@0.1.1

## 0.1.0

### Minor Changes

- 05f2358: Initial public alpha: the map protocol, model port, browser substrate,
  compiler, op runtime, HTTP/MCP server, skill exporter, and the `portolan`
  command.

### Patch Changes

- Updated dependencies [05f2358]
- Updated dependencies [0f9570f]
  - @abubakarsiddiik/protocol@0.1.0
  - @abubakarsiddiik/substrate@0.1.0
  - @abubakarsiddiik/runtime@0.1.0

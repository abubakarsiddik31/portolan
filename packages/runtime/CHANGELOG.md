# @abubakarsiddiik/runtime

## 0.3.1

### Patch Changes

- Updated dependencies [af6a448]
  - @abubakarsiddiik/substrate@0.6.0
  - @abubakarsiddiik/protocol@0.4.0

## 0.3.0

### Minor Changes

- e90ebe7: Features that reported success without proving it now check what they claim:
  
  - A `url` op with no postcondition (a discovered link) no longer verifies just because the navigation worked. Discovery gives each state marks (its main heading, or a named landmark; a URL template such as `/titles/:id` only once two visits agree), and such an op whose target state has marks must land there: a redirect away from the requested path, such as to sign-in, or another known state fails it. The first capture is checked at once and the page is settled only on a miss, so the `url` tier keeps its latency. Ops with their own postconditions, and states with no marks (as in maps published before this), behave as before.
  - A page that looks like an error or not-found page contributes no ops; the crawl records a task saying so.
  - Ops compiled from `map record --gaps` runs start in the state of the page they were recorded on. They used to start in `root` and fail with "needs root, found ...".
  - A capability added by hand (`source: manual` or `code`) with status `missing` becomes `mapped` once a verified op covers it. An exclusion is kept.
  - `map capability add --page` accepts a path (`/titles`) and stores the state it belongs to; an unknown page is refused with the state ids to use. `map record --gaps` also accepts a path in an older ledger.
  - `map coverage` says "nothing discovered" or "only 1 control discovered" instead of 100% when the crawl saw next to nothing.
  - `doctor` passes its clients check only when a client has an MCP server that runs Portolan for this project: this project's `.mcp.json` or entry in `~/.claude.json`, or a user-wide server. The word "portolan" elsewhere in a config file no longer counts.
- 9dd21f9: Sessions stay signed in through a whole build, against apps whose refresh token is single-use:
  
  - A browser closing while a token refresh is in flight waits for it to land before saving the session. Saving earlier kept a token the server had already spent, and the next run, `map record --gaps` after `map build` for one, started signed out.
  - `auth login` with a recipe reloads the signed-in page once to see whether the app rotates its HttpOnly refresh cookie, and records `rotating: true` in the recipe when it does. `map build` then verifies one browser at a time, since parallel browsers from one saved session spend each other's token.
  - A crawl, `record --gaps`, a verification run and an MCP session that land on the sign-in form sign in again from the recipe, once per browser. It is the form's fields, not the path, that trigger it. The substrate takes this as a `relogin` option, and `verifyOp` as a `relogin` factory.
  - `auth login --wait-for` is kept in the recipe, so `auth refresh` and a sign-in mid-run wait for the same signed-in page.
  - A browser saves the session back whenever its page settles with changed cookies (`Engine.persistSession`), so a long MCP session keeps a rotated token, and `http` ops run without a page save the cookies a response sets (`sessionTransport` `onCookies`).

### Patch Changes

- Updated dependencies [1065030]
- Updated dependencies [9dd21f9]
- Updated dependencies [a8b64b2]
- Updated dependencies [19b6b75]
- Updated dependencies [39b99aa]
  - @abubakarsiddiik/substrate@0.5.0

## 0.2.1

### Patch Changes

- Updated dependencies [e98c305]
  - @abubakarsiddiik/substrate@0.4.0

## 0.2.0

### Minor Changes

- 730069f: An `http` op can now authenticate the way the site's own frontend does. The impl takes an optional `auth` that points at where the page keeps its token (`localStorage`, `sessionStorage` or a cookie, with an optional JSON path), so a write to an API on another origin sends `Authorization: Bearer ...` instead of failing with 401. The map stores the location, never the token, and the op fails with `auth_missing` when the token is gone. `map build` records the location from the requests it captures.
- 9c8d776: `http` ops run without a browser. When a saved session exists, `call` sends the op's requests from the server with the session's cookies and the bearer token the impl's `auth` points at, so no Chrome is launched and nothing is rendered or settled. The egress policy still applies, and a fresh `auth login` is picked up without a restart. Chrome opens only when the request was never sent (no session, no token in the saved storage, or a blocked URL); a write the site already answered is not retried through a page.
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
- 282b1c5: `portolan map record --gaps` records a one-click run for every missing button without an agent loop, writing traces tagged with the capability id. A build then covers exactly that capability, so matching no longer depends on a label two pages may share. `open_url` and `fallback_begin` accept an optional `capability` for the same link.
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

## 0.1.6

### Patch Changes

- Updated dependencies [af07fa8]
  - @abubakarsiddiik/substrate@0.2.1

## 0.1.5

### Patch Changes

- Updated dependencies [b724e84]
  - @abubakarsiddiik/substrate@0.2.0

## 0.1.4

### Patch Changes

- 87d27fd: Settle client-rendered pages before verifying or resolving `ui` ops, so a
  locator is not read from the empty shell at `domcontentloaded`.
  
  - The verifier navigates a fresh session with `substrate.goto`, which waits for
    quiescence, instead of the engine's early `navigate`.
  - `runUiOp` settles and retries the initial state, step locators, awaited
    states, postconditions, and extraction when the first capture misses, so a
    `call` on a just-navigated page no longer races hydration.
- Updated dependencies [87d27fd]
  - @abubakarsiddiik/substrate@0.1.2

## 0.1.3

### Patch Changes

- Updated dependencies [af649af]
  - @abubakarsiddiik/protocol@0.2.1

## 0.1.2

### Patch Changes

- Updated dependencies [ee738c0]
  - @abubakarsiddiik/substrate@0.1.1

## 0.1.1

### Patch Changes

- Updated dependencies [099fe69]
  - @abubakarsiddiik/protocol@0.2.0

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

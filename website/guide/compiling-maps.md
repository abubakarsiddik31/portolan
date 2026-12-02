# Build a map

A map is learned, not hand-written. Portolan discovers what a site can do, turns
each finding into a candidate op, and publishes only the ops that pass on a live
run. No OpenAPI file or hand-authored JSON is required.

## Map an app in one command

```bash
portolan init --site herbie --url http://localhost:3000 \
  --login /sign-in --fill Email=APP_USER --fill Password=APP_PASSWORD --wait-for /dashboard
portolan doctor --site
portolan map auto
```

`map auto` runs the steps below in order, on the same files: it signs in again from
the recipe if the session lapsed, discovers the app (`map build`), records a run for
each control the crawl could not map in a browser that refuses writes (`map record
--gaps`), then builds from both, verifies and publishes (`map build --verify
--publish`). It ends with the coverage, the controls excluded as writes with the
command to opt one in, and what to run next. A failed step can be rerun by hand.
`--max-pages`, `--max-gaps`, `--wait-for` and `--settle-ms` pass through. The app must
already be running.

## Start from the live app

```bash
portolan map build --site herbie \
  --url http://localhost:3000 \
  --start "npm run dev" \
  --verify --publish
```

Portolan opens the app in Chromium (the same DOM and CDP surface DevTools uses),
walks same-origin pages, and turns what it finds into drafts:

- every page becomes a URL-only state like `/p/:id`;
- every navigation link becomes a `url` read op;
- every form becomes a typed op: inputs become params, the submit button becomes
  a `ui` step, and a GET form also gets the cheaper `url` route.

Discovery never submits a form. Writes publish only when re-verified with
`--verify-writes` or proven by a recorded run.

The command writes two reviewable files next to the map versions:

```text
maps/herbie/
  draft.json    candidate ops, provenance, and observed params
  tasks.json    what discovery could not know (missing params, outcome checks)
  v1.json       published, verified ops
```

### Pages behind auth

Sign in once in a visible browser and reuse that session. Portolan never sees
the password:

```bash
portolan auth login --url https://careerkor.com/sign-in \
  --out ./.portolan/state/auth.json

portolan map build --site careerkor \
  --url https://careerkor.com/dashboard \
  --storage-state ./.portolan/state/auth.json \
  --verify --publish
```

The same file works for `portolan verify` and the MCP
runtime (`PORTOLAN_STORAGE_STATE` or `storageState` in the config). A different
account means a new file.

#### Unattended sign-in, for CI and long builds

A build can outlast a 15 to 60 minute token, and CI has no one to type a password.
Describe the sign-in once and Portolan replays it headless:

```bash
APP_USER=ada APP_PASSWORD=... portolan auth login \
  --url https://careerkor.com/sign-in --out ./.portolan/state/auth.json \
  --fill "textbox:Username or email=APP_USER" --fill "Password=APP_PASSWORD" \
  --submit "Sign in" --wait-for /dashboard
```

- Values come from the environment variable, or from the file named by `APP_USER_FILE`.
  They are never printed and never written to a config file or the recipe.
- A field is found by role and name, then by a partial name, then by its order on the
  page, so a label with no accessible name still works. For a sign-in that needs more,
  `--script login.mjs` exports `default async (page) => {...}` and leaves the page signed in.
- The recipe is saved beside the session as `auth.json.recipe.json` (variable names only).
  `portolan auth refresh --out ./.portolan/state/auth.json`, or `--env local`, replays it.
- With that `--storage-state`, `map build --verify` replaces a session that is about to
  expire before it starts, and signs in once more and retries an op that failed because the
  session lapsed.
- `portolan auth status --storage-state auth.json` shows when the token expires.
- `--wait-for <path|css>` is kept in the recipe, so every replay waits for the same
  signed-in page. A sign-in form an app renders late is waited for too.
- A crawl, `record --gaps`, a verification run, or an MCP session that lands on the
  sign-in form signs in again from the recipe, once per browser, and goes on. It is the
  form, not the path, that triggers it, so an app whose sign-in lives at `/` does not loop.
- Some apps rotate their refresh token on every use (a single-use HttpOnly cookie), so two
  browsers opened from one saved session spend each other's token. `auth login` reloads
  the signed-in page once to see whether the cookie changes, and records `rotating: true`
  in the recipe when it does. Verification then runs one browser at a time.
- A browser saves the session back when its page goes quiet and when it closes, after any
  token refresh still in flight has landed, and `http` ops run without a page save a
  cookie the response rotates. The next run starts signed in.

### Pages that load slowly

Portolan captures a page once it is quiet: the tree has stopped changing and none of its
own data or code requests are out. A page still loading when the 8-second budget runs out
is reported (`warning: page still loading on /titles: waiting on /api/titles`). For an app
that is just slow, raise the budget; for one that goes quiet before its content arrives,
name what a ready page shows:

```bash
portolan map build --url http://localhost:3000 --settle-ms 15000
portolan map build --url http://localhost:3000 --wait-for "main table"   # or text=Titles
```

Put them in `.portolan/config.json` as `settleMs` and `waitFor` to apply them to every
command, `map record` and the MCP runtime included. A `waitFor` applies to every page, so
pick something every page shows; a page that never shows it is reported, and an invalid
selector fails at once. `doctor --site` checks one page with the same settings.

## Update the map when the app changes

```bash
portolan map update --site herbie --url http://localhost:3000 --verify --publish
```

An update keeps ops that rediscovery did not see, replaces ops it did see after
verification passes, and publishes a new version. A session pins a version, so an
update never changes the meaning of an in-flight call.

If the app has no link or form to start from, record one run instead:

```text
open_url(url, intent)   → explore session + fallback scope
view() / act() / read()  → the task, recorded
fallback_done(scope_id)  → saves the trace
```

Then `portolan map build --site herbie` compiles the trace into candidates.

## Reaching routes a link does not

Discovery follows links. A single-page app often navigates with buttons, list rows, and
workspace switchers, so pages behind them never get crawled. Two flags close the gap:

```bash
portolan map build --site app \
  --url http://localhost:5173/admin --url http://localhost:5173/app \
  --routes-from react-router --src ./src \
  --verify --publish
```

- Repeat `--url` to crawl several entry points in one discovery, so a page is not marked
  `removed` only because another entry point did not reach it.
- `--routes <file>` (one path per line, or a JSON array) and `--routes-from
  react-router|next|sveltekit` list the routes the app has. Routes without parameters are
  crawled directly; at the end `N routes not reached: ...` lists the ones no page matched.
  The react-router reader finds `path="..."` and `path: "..."` strings, so a nested
  relative path is read as written.

## Record the gaps without an agent loop

Most gaps after a crawl are one click on a named control. `map record --gaps` records
them without a model turn per gap:

```bash
portolan map record --gaps --site app --base-url http://localhost:5173 \
  --storage-state auth.json --max 50
portolan map build --site app --verify --publish
```

For each `missing` button it opens the page (a parameterized state is filled from the
sample params discovery saw, or from `--params`), clicks the control by role and name,
and writes a trace tagged with the capability id, so the next build covers exactly that
capability. The summary counts `recorded`, `navigated_away`, `disabled`, `not_found`,
`write`, `skipped`, and `failed`. A control that is not found lists the buttons and links
the page does have, and says why when the page itself looks wrong (still loading, on a
sign-in page); a disabled one becomes `unavailable`. Add `--kind button,link`, `--only
<id,...>`, or `--max N` to narrow it.

Controls are clicked in a browser that refuses any write the click causes (anything but
GET, HEAD, OPTIONS and GraphQL queries); page loads run as normal, so a token refresh still
works. What a click tries to send decides whether it writes, not its label: "New Title"
that posts to `/api/titles` is reported as `write  sends POST /api/titles`, nothing
reaches the server, and the capability is excluded as a write with the command to opt in.
A button that only opens a dialog or filters a list is recorded. Opt a control in, by
label or capability id, and record it again; its click then runs with the guard paused:

```bash
portolan policy allow-write --site app "New Title"
portolan map record --gaps --site app --only titles.button.new_title
```

The opt-ins live in `policies/<site>.json` as `"writes": [...]`. A control that matches a
destructive, cost, billing, or session rule is not clicked at all until it is opted in
(a delete or a sign-out can be a plain GET). `--writes` opts every control in.

An agent recording over MCP can pass `capability` to `open_url` or `fallback_begin` for
the same link.

## What "verified" proves

A `ui` op that only clicks verifies as soon as the locator resolves, so a filter that
does nothing would pass. When `map build` compiles a recorded run it proposes the
postconditions the run showed, and `draft.json` lists them under the op's notes:

- the URL changed: a new path, or a query such as `?range=30d` (`url` with `search`);
- the page moved to a state the map names (`state`);
- a dialog, menu, or alert appeared (`exists`).

Verification then enforces them. A `ui` op with no postcondition gets an
`add_postcondition` task; `--require-post` refuses to verify it, and `"no_post": true`
on the op says the empty list is on purpose. `--no-infer-post` skips the proposals.
Text that changed and the effect of a write are not inferred: a phrase varies between
runs, and a write needs an outcome check.

## Keep the map in sync with the code

`map sync` re-checks only the pages a change touches:

```bash
portolan map sync --site app --since origin/main --verify --publish \
  --fail-on missing,stale --markdown coverage.md
```

It takes the files that differ from the git ref, finds the states they affect, runs a
scoped `map update` on those states, verifies their existing ops again, and then diffs
coverage against the ledger at that ref.

- **Which files affect which pages.** `.portolan/config.json` maps source globs to state
  ids, and a route table read from source (`routesFrom`) attributes the files that define
  a route. Changed source files that neither rule claims are listed, so a rule can be added.

  ```json
  { "sync": { "src": "src", "routesFrom": "react-router",
              "paths": { "src/components/admin/**": ["admin_*"] } } }
  ```
- **Drift is repaired when it is clear.** If an op's locator no longer resolves but the page
  has one control with the same role and a clearly closest name (`30 days` is now
  `Last 30 days`), the op is repaired, verified, and published. Two equally close controls
  is a guess, so the op is marked `stale` instead.
- **`--dry-run`** prints the affected states and stops.
- **`map coverage --diff <v3|git-ref>`** prints what changed: new missing capabilities,
  newly stale or removed ones, newly mapped ones. With a published version it compares ops.
  `--fail-on missing,stale,dropped` exits 1 on a regression, and `--markdown file` writes a
  pull request comment.

In CI, start the app, sign in with the recipe from [Unattended sign-in](#unattended-sign-in-for-ci-and-long-builds),
sync, and fail the pull request when a new control lands unmapped:

```yaml
name: portolan-map
on: pull_request
jobs:
  map:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - run: npm ci
      - name: Sign in
        env: { APP_USER: "${{ secrets.APP_USER }}", APP_PASSWORD: "${{ secrets.APP_PASSWORD }}" }
        run: >
          npx portolan auth login --url http://localhost:5173/login
          --out .portolan/state/auth.json
          --fill "Username or email=APP_USER" --fill "Password=APP_PASSWORD" --submit "Sign in"
      - name: Sync the map
        run: >
          npx portolan map sync --site app --since origin/${{ github.base_ref }}
          --storage-state .portolan/state/auth.json --start "npm run dev"
          --verify --fail-on missing,stale --markdown coverage.md
      - if: always()
        run: gh pr comment ${{ github.event.pull_request.number }} --body-file coverage.md
        env: { GH_TOKEN: "${{ github.token }}" }
```

The sign-in step needs the app running; start it first (`npm run dev &` and wait for the
port) or keep the sign-in in your own script and pass `--script`.

## Where the loop stands

```bash
portolan map status --site app
# app: v3, 41 ops
#   coverage: 41 mapped, 12 missing, 5 excluded, 0 stale (77% of actionable)
#   3 recorded runs not compiled
#   last build 2026-11-23T10:02:11Z (94s): 38 verified, published v3
#     4 x locator did not resolve
#   auth: expires in 11m, refreshable (.portolan/state/auth.json)
#   next:
#     portolan map build --site app --traces-dir ... --verify --publish  (3 recorded runs not compiled)
#     portolan map record --gaps --site app  (12 missing)
```

`status` reads what the loop already keeps: the ledger, the traces, and a build journal
at `.portolan/state/builds.jsonl`, one line per build with its arguments, coverage
before and after, verified ops, failures by op, and duration. A new session, or a
new agent, can pick the work up from it. `--json` gives the same thing as data.

An MCP-only client gets the same loop as tools (`map_status`, `map_gaps`,
`capability_set`, `map_record_gaps`, `map_build`, `map_job`); the two that run a browser
need `confirm: true`. See [MCP tools](/reference/mcp-tools).

## Verification speed

`map build --verify` runs each op in its own browser context inside one shared Chrome.

- Identical param sets run once, and an op with no required params needs one run, not three.
- Reads run side by side (`--concurrency 4` by default). A write always runs alone.
- Ops that verified against the same app build are skipped. The build is `--app-version <v>`,
  or a hash of the HTML served at the base URL, and the record is `verified.json` next to the
  map. `--reverify` runs them again.

## Coverage: the capability ledger

A crawl finds pages, not every capability. `map build` therefore writes
`capabilities.json` next to the map: every link, form, and button it saw on every
visited page, marked `mapped`, `missing`, `excluded`, `unavailable`, `stale`, or
`removed`.

```bash
portolan map coverage --site careerkor --maps ./.portolan/maps
# careerkor: 27 mapped, 48 missing, 51 excluded, 0 stale (36% of actionable)

portolan map capability set --site careerkor --maps ./.portolan/maps \
  --id pricing.button.choose_pro --status excluded --reason "requires a paid plan"
```

The ledger is the reviewable contract:

- `mapped` only when a verified op covers that exact trigger;
- `missing` is the work queue;
- `excluded` requires a reason (destructive, credit-spending, obsolete);
- `unavailable` is a control that was disabled everywhere the crawl saw it; it is not
  work to record, and `--strict` makes `--require-complete` count it;
- `removed` means a crawl reached the page and the control was gone; `stale` means
  an op that used to verify now fails. Both carry `stale_since`. A crawl only judges
  the pages it reached: everything else keeps its status, `last_seen`, and
  `last_verified`;
- a layout control in a landmark (`banner`, `navigation`, `complementary`) that
  appears on three or more pages is one capability with `pages: [...]`, not one per
  page; its op is verified on the page it was recorded on and then valid from all of
  them. `--no-dedupe` keeps one entry per page;
- a name with data in it is a template: `Active 1` is `Active {count}` and
  `Delete a@x.com` is `Delete {email}`, so one entry covers every row. A leading
  number (`30 days`) is a label and stays;
- a manual decision has `source: "manual"` and survives rediscovery;
- code-derived capabilities (`source: "code"`) cover things the crawl cannot see.

Use `--require-complete` to refuse publication while anything is `missing`,
`stale`, or `removed`:

```bash
portolan map build ... --require-complete --verify --publish
```

After a change to one page, re-check only it, and find what nothing has looked at
lately:

```bash
portolan map update --site careerkor --state pricing --verify --publish
portolan map coverage --site careerkor --older-than 7d
```

A parameterized state such as `org_detail` (`/orgs/:id`) needs a param set for the
op that opens it in `--params`.

`portolan init` installs `.portolan/skills/portolan-map/SKILL.md`, the companion skill that
tells a coding agent how to work the ledger until it is complete.

## The backend's endpoints

While `map build` crawls, it also records the API calls each page makes. They are grouped into
endpoints (same method, same path once ids become `{id}`) and written to `endpoints.json` next to
`capabilities.json`, with the query parameters, the JSON body and response keys, the status codes,
the pages that call them and whether the request was authenticated.

`map status` reports how many of them an op's `http` impl reaches and how many writes no op
reaches. A map built from buttons describes the view; this is the list of what the backend can do,
so a write that no button exposed is a visible gap instead of a missing feature nobody noticed.

## Optional: hand-written seed

For a precise contract you can still write `.portolan/maps/<site>/v0.json` by hand and
verify it:

### Initialize

```bash
portolan init ./my-site --site store
```

This writes `.portolan/config.json`, an egress policy at
`policies/store.json`, and the `maps/` and `skills/` directories.

### Write the operations

Create `.portolan/maps/store/v0.json` with states, operations, and their schemas. A
minimal operation:

```json
{
  "name": "search",
  "effect": "read",
  "params": {
    "type": "object",
    "properties": { "query": { "type": "string" } },
    "required": ["query"]
  },
  "returns": {
    "type": "object",
    "properties": { "results": { "type": "array" } }
  },
  "impls": [
    { "tier": "url", "route": "/search?q={query}", "extract": { "kind": "none" } }
  ]
}
```

The full field reference is [Map format v0](/reference/map-format).

### Verify

Verification runs each operation against a live site on a fresh session. Every
operation needs at least three param sets:

```json
{
  "search": [
    { "query": "shirt" },
    { "query": "linen" },
    { "query": "coat" }
  ]
}
```

```bash
portolan verify --map .portolan/maps/store/v0.json --params store.params.json --base-url https://store.example
```

Each operation is reported per tier. A failed verification never publishes.

Verification waits for each page to settle before it reads a state or resolves
a locator. On a client-rendered app the DOM is still empty at
`domcontentloaded`; a `ui` step that misses re-settles and retries against a
fresh capture, so a control that React, Vue, or Svelte renders after the
initial document is not reported as a broken locator.

## Compile from traces

Collect fallback traces from real runs, then compile them into the site's map
with `map build`. It builds on the site's published map (there is no `--map` file
to pick), and verification, not a live capture at compile time, proves each op:

```bash
portolan map build --site store \
  --traces-dir .portolan/state/traces \
  --base-url https://store.example \
  --params store.params.json \
  --outcome-checks store.outcomes.json \
  --verify --publish
```

The compiler proposes candidates, verifies them, and publishes only the ones that
pass, as a new version. A step the map does not cover is named from what was
recorded: a write is named after the click that sent the request.

Reads are verified with the values from the recording plus synthetic variants. A
write changes data, so it runs only with `--verify-writes` and a `--params` file
holding at least three parameter sets for it:

```json
{ "create_api_key": [{ "name": "a" }, { "name": "b" }, { "name": "c" }] }
```

`--outcome-checks` maps a write to the read op that proves it took effect:

```json
{ "create_api_key": "list_api_keys" }
```

With one, a recorded write compiles to an `http` op. Without one it compiles to a
`ui` op that replays the clicks.

The map is versioned: a session pins one version, so a publish never changes the
meaning of a call in flight.

## Export a skill

```bash
portolan export-skills --map .portolan/maps/store/v1.json --trace run-1.json
```

The exporter writes `.portolan/skills/portolan-store/` with `SKILL.md` and
`references/ops.md`. It refuses to write an invalid skill or one that looks like
it contains a secret. See [Skills](/guide/skills).

## The loop

```text
hand-written ops → verify → trace real runs → compile → verify → publish
                                      ▲                         │
                                      └──── repair on drift ◀───┘
```

When a site changes, a drift run reports what broke. Repair proposes new
implementations, verifies them, and publishes a new version. Writes are never
duplicated: the ledger records the outcome before the next attempt.

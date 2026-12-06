# Field evaluation: one real app, December 2026

| | |
|---|---|
| **Date** | 2026-12-03 |
| **Version** | 0.5.0 |
| **App** | A production single-page app on a dev environment: React with TanStack Router, a FastAPI backend, sign-in with an in-memory access token and a rotating refresh cookie |
| **Related** | ADR-005, ADR-009, ADR-010, [QA.md](./QA.md) |

## Summary

Portolan was used end to end on a real app by its own author: install, `init`
with an unattended sign-in, `map auto`, then a QA suite on a named environment.

- **Replay works.** 20 QA cases verified over 3 fresh sessions each, with no flakes.
  Sign-in through a rotating refresh token held for the whole run.
- **Automatic mapping does not.** The map covered 4 of the app's 34 routes, and
  most of its ops were tied to individual records.
- **QA produced false passes.** A read-only environment rendered every signed-in
  page blank, and cases that checked only the URL still passed.
- **Portolan found no app bugs itself.** Three real bugs were found by the agent
  reading pages and source. Portolan recorded and replayed them well.

**Decision.** For the goal of testing an app, use an established tool:
Playwright, recording once and replaying without a model. Stop treating
`map auto` as a map builder. Keep Portolan only where it does something the
established tools do not (see [What nobody else covers](#what-nobody-else-covers)).

## What was run

1. `npm i -g @abubakarsiddiik/portolan` (0.4.2 → 0.5.0), `portolan doctor`.
2. `portolan init --site … --url … --login /sign-in --fill Email=… --fill Password=… --submit "Sign In"`,
   with the values read from `*_FILE` env vars.
3. `portolan doctor --site`: signed in twice from the recipe, page loaded. Pass.
4. `portolan map auto --max-pages 60`: 664 s.
5. `portolan qa init`, an `environments.dev` block, `portolan auth login --env dev --profile admin`.
6. 21 read-only cases written, run, fixed, then `portolan qa verify` (3 replays each).

## Results: mapping

`map auto` discovered 3 ops, recorded 126 gaps (42 recorded, 37 not found,
47 failed), verified, and published v1 with 34 ops.

| Measure | Value |
|---|---|
| Routes in the app (from its route tree) | 34 |
| Routes the map has as states | 4 (plus `root`) |
| Coverage before manual exclusions | 26% (34 mapped, 99 missing, 1 stale) |
| Gaps that were per-record controls (one per owner, file, address, date) | 84 of 99 |
| Ops that are one row's menu, unparameterized (`actions_for_<record>`) | 18 of 34 |
| Ops named after the signed-in user (`account_<name>`) | 1 |
| Ops with no postcondition | 5 |
| API endpoints seen / called by an op | 21 / 0 |

Why, checked against the app's source:

- **Menus were never opened.** The account, help and "New Title" buttons open a
  menu or a panel, so "stays on the list" was the correct landing. The pages
  behind the menu items (`/account`, `/titles/new`, the title summary) were
  never reached.
- **Tabs in the query string were not states.** The app's analyses are
  `?tab=chain-of-title`, `?tab=liens` and so on, on one route. None were modelled.
- **Repeated rows were not recognised as one control.** All 18 row ops come from
  one component rendered per row. `parameterize.ts` works from multiple traces,
  not from repeated siblings in one page.
- **The route source could not help.** `--routes-from` supports `react-router`,
  `next` and `sveltekit` (`sources/src/routes.ts`), not TanStack Router.

One state was correct and looked wrong at first: `/titles/:id` is a separate
processing screen that forwards to `/titles/:id/details` once processing ends.

## Results: QA

| Run | Result |
|---|---|
| First run, `writes: false` | 10/10 pass, every page blank |
| `writes: true`, 21 cases | 17 pass, 4 fail |
| After fixes, `qa verify` | 20 verified (one as a known failure) |
| Final run | 19 pass, 1 known failure, exit 0 |

Of the 4 failures, one was a real app bug and three were test or Portolan
problems. One case also passed while checking nothing: its `absent` locator
matched no element. It was removed.

## Portolan bugs found

| # | Bug | Where to look | Severity |
|---|---|---|---|
| 1 | A read-only environment blocks requests the page makes on load. An app that restores its session with `POST /auth/refresh` renders blank. The substrate already has `readOnly: "actions"`; QA always passes `true`. | `packages/qa/src/runner.ts:294`, `packages/qa/src/service.ts:326` | High |
| 2 | A blank page passes. A case that only checks `url` passes on an empty render. | QA runner checks | High |
| 3 | The verifier built a URL with a corrupted id: a stray `2` appended to the last segment (`…c87723` became `…c877232`), so the op went stale. | URL op verification | High |
| 4 | Per-record controls counted as missing capabilities (84 of 99 gaps). | `map auto`, coverage | Medium |
| 5 | Menus and popovers are not opened during discovery. | `packages/sources/src/dom.ts` | Medium |
| 6 | `menuitemcheckbox` items of an open Radix dropdown were missing from `view`, though present in the page text. | `packages/substrate/src/affordances.ts` | Medium |
| 7 | `press` with no target tried to resolve a textbox and failed (`{ "do": "press", "key": "Escape" }`). | QA runner steps | Low |
| 8 | The `value` of an empty input read back as its label ("Name"). | QA runner reads | Low |
| 9 | The redaction list redacts button labels: "Change Password" became "Change [redacted]". | `packages/qa/src/config.ts:74` | Low |
| 10 | `qa verify` exits 1 when an `expect_failure` case is promoted as intended. | `qa verify` | Low |
| 11 | `--routes-from` has no TanStack Router reader. | `packages/sources/src/routes.ts` | Low |

## Prior art

Every piece of the map idea has been built elsewhere. Compared from their
READMEs and docs, not by running them.

| Piece | Who built it |
|---|---|
| Record once, replay with parameters, fall back to an agent | [browser-use Workflow Use](https://github.com/browser-use/workflow-use). Its README says "very early development", not for production; the fallback is "currently really bad"; self-healing is an open to-do |
| Learn an action once, replay it cached | [Stagehand](https://docs.stagehand.dev/v4/basics/act) `observe` then `act`, with [caching](https://docs.stagehand.dev/v4/best-practices/caching) on Browserbase |
| A workflow as a callable endpoint | [Notte Anything API / Functions](https://www.notte.cc/blog/anything-api-turn-any-browser-workflow-into-a-production-ready-api) |
| Browser traffic → typed API client | [Integuru](https://github.com/Integuru-AI/Integuru), [Reverse API Engineer](https://github.com/kalil0321/reverse-api-engineer), [mitmproxy2swagger](https://github.com/alufers/mitmproxy2swagger) |
| A library of site ops agents call over MCP | [API Anything](https://github.com/goodnight000/api-anything) (September 2026): self-healing, read operations, MCP server. The closest match to "chart the web once" |
| An agent that plans, writes and repairs tests | [Playwright test agents](https://playwright.dev/docs/test-agents) |
| Sites publishing their own tools | WebMCP, a Chrome origin trial (M149–M156), shipping targeted for M157 |

### What nobody else covers

- **Governed writes:** declared effects, confirmation, idempotency keys,
  `unknown_outcome` that is never retried, a write ledger.
- **A trust gate:** verified only after N fresh replays; editing a file cannot
  forge it.
- **QA cases and ops as one object**, as files in git, run by the caller's agent.

Writes are what ADR-009 already names as the defensible wedge.

## Decision

**For testing an app:** Playwright, recording once and replaying without a model.

| Step | Cost |
|---|---|
| Save a session per role: `npx playwright codegen --save-storage=auth.json <url>` | $0 |
| Record a flow with checks: `npx playwright codegen --load-storage=auth.json <url>` | $0 |
| Run it: `npx playwright test` | $0, no model calls |
| A test breaks after a UI change: an agent fixes the locator once | Paid once per breakage |
| A flow nobody wants to click through: an agent writes it once | Paid once |

The model is paid only to learn or repair, never to run. This is the economics
Portolan's maps aimed for, on a tool that already exists.

**For Portolan:**

1. Stop treating `map auto` as a map builder. Keep it, if at all, as
   `map inventory`: coverage only, never publishing ops.
2. Fix bugs 1–3 before any further QA use. They make results wrong without saying so.
3. If Portolan continues, narrow it to governed writes for apps you own or test,
   as a layer over Playwright (a fixture or an MCP wrapper that adds
   idempotency, confirmation and a ledger), rather than a separate runner.
4. Build any future map from recordings and observed traffic, not a crawl.
   Keep the op format compatible with OpenAPI and WebMCP.

## Next measurement

Give one QA person one ticket on a real app, with no source access. Have them do
it with Playwright codegen and, separately, with Portolan QA. Record time,
model tokens, cases verified, and false passes. That answers whether the narrow
version is worth building.

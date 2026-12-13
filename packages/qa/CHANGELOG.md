# @abubakarsiddiik/qa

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
  - @abubakarsiddiik/runtime@0.3.1

## 0.4.0

### Minor Changes

- 97f5a87: Scope a change from the OpenAPI spec and design its tests. `qa_change_start` records the operations the change adds, changes or removes (from the spec at the base ref, or what `qa api generate` last saw). `qa_change_design` proposes risk-tagged conditions per operation (equivalence, boundary, negative, authz, idempotency, state, plus OWASP checks such as mass assignment and data exposure) and lists what the generated cases cannot cover. `qa_api_generate` takes `for_change` or `operations` to build cases only for those operations, and `check.run` links a whole run to conditions by operation and check class. `qa plan --base REF` compares the diff with a chosen ref.
- 201cc27: Add change QA records. `qa_change_start`, `qa_change_update`, `qa_change_status`, `qa_change_verdict` and `qa_change_record` (and `portolan qa change ...`) let an agent test one feature or fix and keep a durable record: acceptance criteria, risk-tagged test conditions, checks read from real runs, findings, exploratory notes and a verdict. The verdict is computed from exit criteria in code, so a manual note cannot prove a high-risk condition, a fix needs a passing re-run, and a failing condition needs a finding.
- c15807d: Add the `portolan-qa-change` playbook skill, installed by `qa init`, and finish change QA. `qa change exec`, `qa change import` and `qa change tools` mirror the MCP tools, and `qa api generate` takes `--for-change ID` or `--operations a,b`. A run linked to a record now takes the worst result per condition, so one failing case among several passing ones can no longer read as a pass. Documents the model in QA.md and the guide, with ADR-012.
- 97f5a87: Harness the project's own test tools from a change record. Declare named tools in `qa.tools` (no shell, working directory confined to the project, environment allowlist, scrubbed logs). `qa_tools` lists them, `qa_exec` runs one and `qa_import` ingests a JUnit file; both attach the result to a change record as evidence for the conditions the agent names. A run with no tests, or only skipped tests, is an error rather than a pass.
- 19a9034: QA can test a backend over HTTP without a browser, in any language. `portolan qa api init --spec openapi.yaml` points a project at an OpenAPI 3.0/3.1 document (a file, or a URL fetched once and saved), `plan` shows the suite it would generate and what it cannot cover, `generate` writes it as draft cases, and `qa verify --suite api` promotes what passes. The suite follows the Schemathesis check catalog: documented status, content type and schema, no 5xx, invalid input rejected, missing or bad auth refused, create, read back, update, delete and 404 with cleanup, repeated PUT and DELETE, `Idempotency-Key` replay, and with `--profiles owner,other` object-level authorization. Streaming (SSE, NDJSON) and LLM endpoints are checked by properties: event order, terminal event, time to first byte, gaps, assembled text against a JSON Schema, and a pass rate over samples. `sync` updates cases after the spec changes and `coverage` shows operations by check. A hand-edited case is never overwritten.
  
  Underneath, a case with `"mode": "http"` is a list of request steps with `save`, `${uniq}`, `teardown`, and `status`, `json`, `header`, `schema`, `latency_ms` and `stream` checks. A request must return 2xx unless a status check says otherwise; effect is derived from the method; an environment's `auth` block reads bearer, header or basic credentials from `QA_*` variables; requests stay on the environment's origin without following redirects; a write that times out is `unknown_outcome` and is never retried. MCP gains `qa_api_import`, `qa_api_plan`, `qa_api_generate` and `qa_api_coverage`, and `qa api init` installs the `portolan-qa-api` skill. Existing browser cases are unchanged.

### Patch Changes

- 1af121c: Fix two false results in `qa api`. An invalid-input case now passes only on a validation status (400, 422 or a 4xx the spec documents), not on any 4xx, so a 401 from a missing or expired token no longer counts as a rejection. A 401 the case did not expect is reported as `auth_missing` instead of `assertion_failed`.

## 0.3.2

### Patch Changes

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

- 71f3e62: This release adds `map sync`, `map status`, `map record --gaps`, `policy allow`, `auth refresh` and unattended sign-in, and in QA `expect_failure` and waiting checks, so the CLI and QA move to a new minor version.
  
  A path segment like `p_101`, `ord_1` or `usr_9f3a` is now an id, so `/p/p_101` and `/p/p_102` are one state and one parameterized op. Every flag the CLI reads as a boolean (`--dry-run`, `--all`, `--allow-unverified`, `--changed`, `--mcp`, `--include-quarantined` were missing) no longer swallows the next argument.
- 3b0151c: A write op in a QA case now runs through the same guard as an MCP write. An irreversible op needs `confirm`, each write has an idempotency key in the write ledger (a step can set `idempotency_key`), and the op's `outcome_check` settles a write whose result is in doubt. `QaService` takes an optional `ledger` so QA writes and MCP writes share one.

### Patch Changes

- a219edd: A write case's `map.op` is now checked: the map version must exist, the op must be in it with the case's `effect`, and an irreversible op's step needs `confirm: true`. It is enforced at `qa case write`, reported by `qa sync`, and a case with a wrong link is not run (it returns an `invalid_request` error). `map: { site, pending: "<why>" }` marks a write that has no op yet, and `qa sync` lists those.
- 9c2c103: Redaction no longer rewrites case ids. `auth/wrong-password-shows-error` stays that in run results, evidence and the commands the result suggests, so results still match their case files; secrets and secret-looking keys are redacted as before.
- effd6d1: A case for a known bug can be marked `expect_failure: { reason, issue? }`. `qa verify` promotes it when it fails with the same code and step on every replay, and `qa run` reports it as `known_failure` (the run stays green) instead of skipping it as unverified. When it starts passing the run reports `fixed` and says to remove the marker. A different failure is still a `fail`.
- 3f78adf: QA checks retry until the run's timeout instead of judging the first view, so an async page passes without a manual `await` and `absent` cannot pass before the page renders. `await` also takes `visible`, `absent` and `value`. The `url` check and `await url` can assert a query or fragment (`"/analytics\?range=30d"`, or `{ pathname, query, hash }`). A failure's evidence folder gains `text.txt` with the full page text, `page.png` when screenshots are on, and `read_scope` in `result.json` when a dialog scoped the read.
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
- Updated dependencies [af07fa8]
  - @abubakarsiddiik/substrate@0.2.1
  - @abubakarsiddiik/runtime@0.1.6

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

### Patch Changes

- Updated dependencies [b724e84]
  - @abubakarsiddiik/substrate@0.2.0
  - @abubakarsiddiik/runtime@0.1.5

## 0.1.5

### Patch Changes

- Updated dependencies [87d27fd]
  - @abubakarsiddiik/substrate@0.1.2
  - @abubakarsiddiik/runtime@0.1.4

## 0.1.4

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

## 0.1.3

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
- Updated dependencies [ee738c0]
  - @abubakarsiddiik/substrate@0.1.1
  - @abubakarsiddiik/runtime@0.1.2

## 0.1.2

### Patch Changes

- Updated dependencies [099fe69]
  - @abubakarsiddiik/protocol@0.2.0
  - @abubakarsiddiik/runtime@0.1.1

## 0.1.1

### Patch Changes

- 0ddb4a0: Add qa_generate and qa_repair, completing the QA package's M2 surface:
  generate turns a loose spec or a recorded trace into a draft case (goto steps
  from route changes, semantic steps from located acts, secret-looking fill
  values become env references), and repair recovers a moved or renamed target
  from a failed run by name similarity, rewrites the case as a draft, records a
  selector drift event, and confirms with one run. Both write through the same
  draft path as qa_case_write; only qa_verify promotes.

## 0.1.0

### Minor Changes

- 0f9570f: Add local, agent-first QA: a deterministic test runner with a local SQLite
  store, database-derived verification, MCP tools and CLI commands, and case
  files that compose UI steps and map ops. The substrate gains an optional
  viewport screenshot for evidence.

### Patch Changes

- Updated dependencies [05f2358]
- Updated dependencies [0f9570f]
  - @abubakarsiddiik/protocol@0.1.0
  - @abubakarsiddiik/substrate@0.1.0
  - @abubakarsiddiik/runtime@0.1.0

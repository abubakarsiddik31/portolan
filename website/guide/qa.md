# QA your app

Portolan QA turns your coding agent into the test author. Cases are JSON files
under `.portolan/qa/`, reviewed in git. Runs are deterministic — no model in
the run path — with typed results, evidence, and a local SQLite history under
`.portolan/state/`.

The agent authors and repairs the tests; the runner replays them.

## Set up

Inside your project (the app under test):

```bash
portolan qa init --base-url http://127.0.0.1:3000
```

This writes `.portolan/config.json`, the `.portolan/qa/cases` and
`.portolan/qa/suites` directories, `.portolan/skills/portolan-qa/SKILL.md`,
and `.portolan/.gitignore` (which ignores `state/`). It prints the MCP snippet
for your harness and the root `.mcp.json` path; pass `--mcp` to write or merge
that file. It never modifies the root `.gitignore`. Ask the agent to read the
skill, then restart the harness so the QA tools load. `portolan qa doctor`
(CLI) checks config, database, and the browser; there is no `qa_doctor` MCP
tool.

## The loop

1. After a change, call `qa_plan`. It returns the cases the diff touches
   (`touches` globs and routes) and any that are not verified.
2. Run the selection with `qa_run`. Results are typed: `fail_code` is the
   contract the agent branches on (`not_found`, `stale_ref`,
   `assertion_failed`, `value_lost`, …).
3. On a locator failure (`not_found`, `stale_ref`, `not_interactive`), call
   `qa_repair`. It replays to the failure, recovers the moved or renamed
   target by name similarity, rewrites the case as a draft, records a drift
   event, and confirms with one run.
4. Fix the app or the expectation, then rerun.

## Authoring

One case per file, `.portolan/qa/cases/<id>.json`, the id matching the path:

```json
{
  "schema": 1,
  "id": "auth/login",
  "title": "Login",
  "suite": "smoke",
  "effect": "read",
  "steps": [
    { "goto": "/sign-in" },
    { "do": "fill", "target": { "role": "textbox", "name": "Email" }, "value": "${fixture.user.email}" },
    { "do": "click", "target": { "role": "button", "name": "Login" } }
  ],
  "expect": [{ "url": "/dashboard" }]
}
```

The agent can also hand `qa_generate` a loose step list (`from_spec`) or a
recorded trace file (`from_trace`). Generate fills the defaults, and replaces
secret-looking fill values with `${env.QA_*}` references — a recorded
password never lands in a case file.

Fixtures resolve at run time from `.portolan/qa/fixtures.json`; secrets are
env references. Evidence is redacted before it is written.

Matching that trips people up first:

- `name` is the whole accessible name. A list row's link is often named by the
  whole row, so use `"name_contains": "Cap theorem"` (any case) instead.
- Page text is compared as rendered, case and line breaks included. CSS that
  upper-cases a label, or a count split across two elements, breaks a plain
  `contains`; add `"normalize": "text"` to the `await text` step or the
  `text` check. A failing check says when this would have matched.
- A `url` pattern is checked against the path unless it contains `\?` or `#`;
  use `{ "url": { "query": { "cat": "entities" } } }` for a query value.
- `{ "do": "press", "key": "Enter" }` with no target presses the key on the
  focused element: the field the last `fill` typed into.
- `select` matches an option's `value`, then its visible label.

A mobile layout: set `"viewport": { "width": 390, "height": 844, "is_mobile":
true }` on the case (or `qa.viewport` for every case), and add
`{ "do": "screenshot", "name": "home-mobile" }` where you want a picture. It
is saved as `home-mobile.png` in the run's evidence folder and listed in the
result's `screenshots`.

Shared server state: a suite file can reset it around every case it runs.

```json
{
  "schema": 1,
  "name": "inbox",
  "title": "Inbox",
  "include": { "globs": ["inbox/*"] },
  "before_each": [{ "request": { "method": "POST", "path": "/test/reset" } }]
}
```

`after_each` runs after each case, pass or fail. A browser case may also start
with request steps in its `setup`.

While writing a case, `portolan qa run --case ID --allow-unverified --timeout
2000` fails a wrong expectation in two seconds instead of fifteen, and
`qa.quietMs: 200` shortens the wait after each step on a fast local app.

## Test a backend

Any backend, in any language, with no browser. Give Portolan the OpenAPI spec
and it tests the API the way a QA engineer would: every operation, its bad
input, its auth, the lifecycle of what it creates, and what happens when a
request repeats.

```bash
portolan qa api init --spec openapi.yaml     # or a URL, e.g. http://localhost:8000/openapi.json
portolan qa api plan                          # what it would test, and what it cannot
portolan qa api generate                      # draft cases under .portolan/qa/cases/api/
portolan qa verify --suite api --env dev --as admin
```

`init` works in a repo that contains only the spec, and installs the
`portolan-qa-api` skill so your agent knows the loop.

Name the environment in `.portolan/config.json`, with credentials read from
`QA_*` environment variables:

```json
{
  "environments": {
    "dev": {
      "baseUrl": "http://localhost:8000",
      "writes": true,
      "auth": { "admin": { "type": "bearer", "env": "QA_ADMIN_TOKEN" } }
    }
  }
}
```

`writes` is off by default, so a new environment can only read. Point writes at
a dev or QA environment, never production. A POST that only reads, such as a
search or an LLM completion, runs on a read-only environment once you list it:
`"safeRequests": ["POST /v1/chat"]`.

What it generates, from the Schemathesis check catalog: the documented status,
content type and schema; no 5xx; invalid input rejected with a 400 or 422 (or another 4xx the spec documents; a 401 is not a rejection); missing or
bad auth refused; create, read back, update, delete and then 404, with cleanup;
repeated PUT and DELETE and `Idempotency-Key` replay; and, with
`--profiles owner,other`, that one account cannot reach another's object.
Whatever it cannot cover is listed with a reason, never skipped silently.

Streaming and LLM endpoints are checked by properties: the event order, a
terminal event, time to first byte, gaps, assembled text that must parse and
match a JSON Schema, and a pass rate over several samples for output that
varies. Hints go in the spec under `x-portolan-qa`.

After the spec changes, `portolan qa api sync` updates the cases for changed
operations, and `portolan qa api coverage` shows what is covered and verified.

## Test a change

A feature or a fix is tested as a change, not as a whole suite. The agent plays
the QA engineer and Portolan supplies the instrument: scope, safe probes,
evidence, a record and a verdict.

```bash
portolan qa change start "Notes: reject an empty title" --criterion "an empty title is rejected"
portolan qa change design notes-reject-an-empty-title      # proposed conditions by technique and risk
portolan qa api generate --for-change notes-reject-an-empty-title
portolan qa run --suite api --env dev --as admin --allow-unverified
portolan qa change verdict notes-reject-an-empty-title     # pass, conditional, blocked or fail
```

Everything is kept in `.portolan/qa/records/<id>.json` with a Markdown summary
you can paste into the pull request: criteria, conditions, checks, findings with
steps to reproduce, and the verdict.

The verdict is computed, not chosen. It passes only when every criterion and
every high-risk condition has a passing run (a note saying "looks fine" does not
count), no critical or high finding is open, and a bug marked fixed is shown
fixed by a run made after the failure. A waiver needs a reason and is listed.
`portolan qa change verdict` exits non-zero unless it is a pass, so CI can gate
on it.

Your own tests count too. Declare them under `qa.tools` in
`.portolan/config.json` and the agent runs them by name; Portolan reads their
JUnit result and attaches it to the record:

```json
{ "qa": { "tools": { "pytest": {
  "command": ["uv", "run", "pytest", "-q", "--junitxml={report}"], "cwd": "backend" } } } }
```

```bash
portolan qa change exec pytest --record notes-reject-an-empty-title --conditions c3
portolan qa change import ci-results.xml --record notes-reject-an-empty-title --conditions c3
```

The agent never supplies a command line, tools run without a shell inside the
project, and a run with no tests is an error, not a pass.

## Environments and sign-in

To test dev, QA, and prod without handing the agent a credential, name each
target in `.portolan/config.json` and sign in once per account:

```json
{
  "environments": {
    "dev":  { "baseUrl": "https://dev.app.com", "profiles": ["admin", "member"], "writes": true },
    "qa":   { "baseUrl": "https://qa.app.com",  "profiles": ["admin"], "writes": true },
    "prod": { "baseUrl": "https://app.com",     "profiles": ["readonly"] }
  }
}
```

```bash
portolan auth login --env qa --profile admin   # a person signs in, MFA included
portolan auth status                           # which profiles have a session
portolan qa run --env qa --as admin --all
```

The agent calls `qa_environments`, then `qa_run { env: "qa", as: "admin" }`. It
picks names. It never sees a password, cookie, or session path.

- **The session is saved outside the repo**, in `~/.portolan/sessions/` (or
  `$PORTOLAN_HOME`), created `0600` in a `0700` directory. Portolan does not
  store your password. `auth login --env` waits for you to press Enter, so MFA
  or an identity-provider redirect cannot be mistaken for a finished sign-in.
- **`writes` defaults to `false`.** A read-only environment skips every case
  whose `effect` is not `read`, and the browser aborts any non-GET, HEAD, or
  OPTIONS request. An app that reads over POST (GraphQL) needs `"writes": true`
  with a read-only account.
- **A run stays on its origin.** A `goto`, an op's `http` request, or an op's
  `url` navigation to another origin fails, and a `${env.QA_*}` value is only
  typed on the environment's origin. A server redirect is not blocked.
- **An expired session** fails like any broken page; the result's `next` names
  the `auth login` command for a person to run.
- `QA_BASE_URL` cannot be combined with `--env`. Unknown keys under an
  environment are errors, so a typo cannot leave prod writable.

Use dedicated test accounts, and a genuinely read-only account for prod. A saved
session is as powerful as the account it belongs to. Whoever can read the file
can replay it, so the file's location and mode are the protection, not a gate
inside Portolan. An agent with a shell as your user can read it.

Secrets in cases are `${env.QA_*}` references: only `QA_*` variables resolve,
and only in a step's `value` or `params`. Every resolved value is scrubbed from
results, evidence, and the database in raw, URL-encoded, JSON-escaped, and
base64 form, and values shorter than four characters are not scrubbed.

## Trust

- A generated or repaired case is always `draft`.
- `qa_verify` replays a case N times on fresh sessions; only then is it
  `verified`, and the record lives in the database, not the JSON.
- Editing a verified case demotes it to draft. That is correct.
- `qa_run` refuses unverified cases unless told otherwise.
- A case whose file disappears (a branch switch) is `orphaned` and comes back
  when the file does. `qa run` lists every matched case it did not run.

## Run in CI

A fresh clone has no `.portolan/state/`, so it has no record of which cases
were verified. `qa verify` also writes that record into each case file
(`verifiedSha`), and a reviewed pull request is what makes it trustworthy:

```bash
npm ci
npm run serve:fixture &          # serve the app on qa.baseUrl
npx portolan qa sync
npx portolan qa run --all --trust-committed --reporter junit --out qa.xml
```

`--trust-committed` runs a case only if its file's `verifiedSha` matches its
content, so a case edited after verification is reported as unverified, not
run. Use `--allow-unverified` instead to run every case, drafts included.
Upload `.portolan/state/qa/runs/` as an artifact to keep the evidence of a
failed run.

## Tools

| Tool | Purpose |
|---|---|
| `qa_list` | Case index with status, suite, tags |
| `qa_plan` | Cases affected by the current diff |
| `qa_run` | Execute a selection; typed per-case results |
| `qa_status` | A run's status, summary, and per-case outcomes |
| `qa_result` | One case's failure: expected vs actual, evidence paths, `next[]` |
| `qa_case_read` / `qa_case_write` | Read or write a case file |
| `qa_generate` | Normalize a spec or a recorded trace into a draft |
| `qa_verify` | Replay N times; the only path to `verified` |
| `qa_repair` | Recover a broken locator from a failed run |
| `qa_coverage` | Routes covered by cases, and the gaps |
| `qa_report` | JSON, markdown, or JUnit XML for a run |
| `qa_api_import` | Point the project at an OpenAPI spec; optionally generate the suite |
| `qa_api_plan` | What the API suite would contain, and what it cannot cover |
| `qa_api_generate` | Write the API suite as draft cases |
| `qa_api_coverage` | Operations by check: covered, verified, gaps |
| `qa_change_start` / `qa_change_design` | Open a change record; propose its test design |
| `qa_change_update` | Add conditions, link runs, write findings, waive with a reason |
| `qa_change_status` / `qa_change_verdict` / `qa_change_record` | Where it stands; the computed verdict; the Markdown summary |
| `qa_tools` / `qa_exec` / `qa_import` | Run a declared test tool or read a JUnit file, as evidence on the record |

The same surface is on the CLI as `portolan qa <command>`.

The full design — storage model, schema, runner contract, trust lifecycle —
is in [docs/QA.md](https://github.com/abubakarsiddik31/portolan/blob/main/docs/QA.md).

# Dogfood: `qa api` against a real FastAPI backend (2026-12-03)

First run of the HTTP engine (PR 208) against a real backend: the Title Review API, a FastAPI app with a
live OpenAPI 3.1 spec, served on `127.0.0.1:8080`.

## Setup

- Scratch project outside the repo. `portolan qa api init --spec http://127.0.0.1:8080/openapi.json`.
- Environment `local`, `writes: false`.
- No real credentials. The agent never handles them, so the run used a dummy bearer token
  (`QA_ANON_TOKEN`). Every authenticated call therefore returned 401. The run measures the
  tool's behaviour without a login, not the backend's behaviour.

## Numbers

| | |
|---|---|
| Spec | 232 paths, 271 operations (143 GET, 88 POST, 20 PATCH, 17 DELETE, 11 PUT) |
| Generated | 354 cases: 71 happy, 256 invalid, 10 auth, 1 stream, 14 lifecycle, 2 idempotency |
| Run result | 248 skipped (write on a read-only environment), 62 passed, 44 failed |

## What the run showed

### False passes: negative cases pass on a 401

56 `invalid` cases ran (the read-only ones) and passed. **42 of them passed on a 401**, because the
check is "any 4xx". Authentication rejected the request before validation saw it, so the case
proved nothing about input validation. Only 14 passed on a real 422. Once a valid token is
used the numbers change, but the check would still accept a 401, 403 or 404 as "invalid input
rejected".

### False failures

- **36 happy cases failed on a 401** (plus 1 on `invalid_client`). The credential is missing or
  wrong, not the backend. These are reported as `assertion_failed`, the same code as a real bug.
- **7 happy cases failed on a 422** `invalid_range`: the generator produced a `from` after `to`.
  The spec cannot express that cross-field rule. The escape hatch is `x-portolan-qa.request.query`,
  but nothing tells the operator this is the cause.

### Coverage gaps

- **Multipart is unsupported.** `POST /api/v1/cases` is multipart, and so are 7 other operations
  (documents, feedback, CSV invitations). Cases are the central resource, so roughly 150 operations
  under `/cases/{case_id}/...` have no happy path and no lifecycle: they need a case that nothing
  can create.
- Login and password endpoints are skipped until `x-portolan-qa.request.body` carries `${env.QA_*}`.
- 55 write cases leave data behind each run.
- The spec declares only `basicAuth`, but the app signs in with a bearer token. The suite follows
  the spec, so the `auth` class covers two operations.

### Rough edges in setup

- An environment with no credentials still needs `profiles`, and `--as <profile>` then demands a
  saved browser session. There is no way to run an anonymous API check.
- A config error (`profiles must be a non-empty array`) prints a raw Node stack trace.

## After the fix (branch `fix/qa-api-negative-status`)

Same spec, same dummy token, re-generated and re-run:

| | Before | After |
|---|---|---|
| Invalid-input cases passing on a 401 | 42 | 0 |
| Invalid-input cases passing on a real 422 | 14 | 14 |
| Happy and invalid cases failing on a 401 | 37 | 79 `auth_missing` (the 42 above plus these, now named as credential problems) |
| Failing on a generator 422 `invalid_range` | 7 | 7 (follow-up 4) |

The first fix missed the case-level `expect` that every generated case uses; the dogfood re-run
caught it, and a test for it was added.

## Follow-ups, most valuable first

1. ~~Negative cases must pass only on a validation status~~ Done.
2. ~~Report a 401 as `auth_missing`~~ Done. A 403 is still an assertion failure: it can be a real authorization bug.
3. Multipart bodies from the schema (a generated file part), so `POST /cases` can start a lifecycle.
4. Name the likely cause when a generated request gets a 422 (cross-field rule, point at `x-portolan-qa.request`).
5. Anonymous API environments. Print config errors without a stack trace.

## Still to do

Re-run with a dev login (the person sets `QA_*`) on an environment with `writes: true`, then
count false passes and failures again with a real token.

---
"@abubakarsiddiik/qa": minor
---

QA can test a backend over HTTP without a browser. A case with `"mode": "http"` is a list of request steps: each sends a method, path, query, headers and a JSON or form body, saves values from the response for later steps (`${save.id}`, `${uniq}` for a value that differs every attempt), and checks `status`, `json`, `header`, `schema` or `latency_ms`. A request must return 2xx unless a status check says otherwise, so a failed sign-in cannot pass silently. `teardown` steps run after a pass or a failure to remove what the case created. An environment's `auth` block gives each profile bearer, header or basic credentials from `QA_*` variables, so an API profile needs no saved browser session. Requests stay on the environment's origin, a mutating request is refused in a read-only environment or a `read` case, redirects are not followed, and a write that times out is `unknown_outcome` and is never retried. Existing browser cases are unchanged.

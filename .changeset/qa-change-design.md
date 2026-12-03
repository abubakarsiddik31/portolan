---
"@abubakarsiddiik/qa": minor
"@abubakarsiddiik/portolan": minor
---

Scope a change from the OpenAPI spec and design its tests. `qa_change_start` records the operations the change adds, changes or removes (from the spec at the base ref, or what `qa api generate` last saw). `qa_change_design` proposes risk-tagged conditions per operation (equivalence, boundary, negative, authz, idempotency, state, plus OWASP checks such as mass assignment and data exposure) and lists what the generated cases cannot cover. `qa_api_generate` takes `for_change` or `operations` to build cases only for those operations, and `check.run` links a whole run to conditions by operation and check class. `qa plan --base REF` compares the diff with a chosen ref.

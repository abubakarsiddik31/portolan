---
"@abubakarsiddiik/qa": patch
"@abubakarsiddiik/portolan": patch
---

Fix two false results in `qa api`. An invalid-input case now passes only on a validation status (400, 422 or a 4xx the spec documents), not on any 4xx, so a 401 from a missing or expired token no longer counts as a rejection. A 401 the case did not expect is reported as `auth_missing` instead of `assertion_failed`.

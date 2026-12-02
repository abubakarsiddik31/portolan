---
"@abubakarsiddiik/portolan": minor
---

`init --url` now sets `baseUrl`. `init --login <page> --fill Label=ENV_VAR --wait-for <path|css>` (or `--script`) saves a sign-in recipe beside `.portolan/state/auth.json` and points `storageState` at it, without signing in. `doctor --site` checks a site the way a build sees it: it signs in twice from the recipe, loads `baseUrl` in a read-only browser, and reports where it landed, its controls against the DOM's clickable elements, requests still pending, hosts the policy blocks, the session's expiry, and a rotating refresh token, then names the command to run next.

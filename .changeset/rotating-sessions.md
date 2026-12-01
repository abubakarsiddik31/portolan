---
"@abubakarsiddiik/substrate": minor
"@abubakarsiddiik/portolan": patch
---

Sessions survive apps that rotate their refresh token. A browser opened from a `--storage-state` file now merges its session back into that file when it closes, so the next run is still signed in. A cookie the browser dropped keeps its saved value, so a run that signs out cannot wipe a working session.

`auth login` no longer saves an empty session when the start URL redirects to a sign-in page. In a terminal it asks you to press Enter once signed in, `--wait-for <path|selector>` says what signed in looks like, and a session with no cookies and no localStorage is refused. When a `map build` crawl finds nothing, it says where the crawl landed and the first task it recorded, and `init` without `--url` prints how to allow your app's host.

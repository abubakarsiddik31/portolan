---
"@abubakarsiddiik/substrate": minor
"@abubakarsiddiik/sources": patch
"@abubakarsiddiik/compiler": patch
"@abubakarsiddiik/server": patch
"@abubakarsiddiik/portolan": patch
---

Pages are captured once they have loaded, not while they show a spinner. Settle now waits until no request the page renders from is in flight, as well as for the page to stop changing: a token refresh or a list call that takes longer than 750ms no longer gets the loading state captured as the page. Only requests the navigation or action caused count, so polls, long polls, event streams and third-party scripts do not hold it. This fixes empty crawls (`marks: []`, no controls), `map record --gaps` reporting `not_found`, MCP `view` returning 0 affordances, and the intermittent `no field "Email"` on `auth login --fill` against single-page apps.

When a page still shows no controls, Portolan says why: still loading (with the requests it waited on), ended on a sign-in page, or controls in the DOM that the accessibility tree does not show. `map build` prints it per page, `map record` adds it to `not_found`, and MCP `view` adds a `no affordances:` line. The engine gains an optional `pending()` method and captures report a `clickable` count.

A failed verification now says why each implementation failed (for example `ui: step 0: locator did not resolve`) instead of only `every impl failed`.

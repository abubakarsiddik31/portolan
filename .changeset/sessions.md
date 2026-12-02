---
"@abubakarsiddiik/portolan": minor
"@abubakarsiddiik/substrate": minor
"@abubakarsiddiik/compiler": minor
"@abubakarsiddiik/runtime": minor
"@abubakarsiddiik/server": patch
---

Sessions stay signed in through a whole build, against apps whose refresh token is single-use:

- A browser closing while a token refresh is in flight waits for it to land before saving the session. Saving earlier kept a token the server had already spent, and the next run, `map record --gaps` after `map build` for one, started signed out.
- `auth login` with a recipe reloads the signed-in page once to see whether the app rotates its HttpOnly refresh cookie, and records `rotating: true` in the recipe when it does. `map build` then verifies one browser at a time, since parallel browsers from one saved session spend each other's token.
- A crawl, `record --gaps`, a verification run and an MCP session that land on the sign-in form sign in again from the recipe, once per browser. It is the form's fields, not the path, that trigger it. The substrate takes this as a `relogin` option, and `verifyOp` as a `relogin` factory.
- `auth login --wait-for` is kept in the recipe, so `auth refresh` and a sign-in mid-run wait for the same signed-in page.
- A browser saves the session back whenever its page settles with changed cookies (`Engine.persistSession`), so a long MCP session keeps a rotated token, and `http` ops run without a page save the cookies a response sets (`sessionTransport` `onCookies`).

---
"@abubakarsiddiik/portolan": minor
"@abubakarsiddiik/sources": minor
---

Removed features that returned empty or misleading results, so a failure is no longer mistaken for a finished step:

- `map build --explore` is gone. It clicked buttons the crawl already listed, so with nothing discovered it found nothing, and it could click a write such as "New" or "Create". Use `map record --gaps` to click missing controls, and `--routes`/`--url` for pages only a button reaches. `discoverDom` no longer takes `explore`.
- `portolan compile` is gone. Compile traces with `map build --traces-dir <dir> --verify --publish`, which takes `--params`, `--outcome-checks` and `--verify-writes`. It differs in two ways: it builds the site's map instead of extending a `--map` file you name, and it does not capture a url op's post-state from the live page, so verification proves those ops. The `runCompile` export is removed.
- `portolan bench` is gone: it only ran from a source checkout. Use the bench package scripts there. The `runBench` export is removed.
- `doctor` no longer warns about model providers: no command uses one.
- `auth login` without a terminal no longer treats a URL change as a finished sign-in, which saved an empty session when the start URL redirected to the sign-in page. It needs `--wait-for <path|css>`, or `--fill`/`--script` to sign in unattended.
- `map capability add --kind link --target` is gone. Links come from the crawl; add an unreached route with `map build --routes` or `--url`.

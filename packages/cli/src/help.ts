const CONFIG_FLAG = "  --config <path>        config file (default ./.portolan/config.json)";

const BROWSER_FLAGS = `  --chrome <path>        Chrome binary (default: CHROME_PATH or auto-detect)
  --headed               show the browser window
  --storage-state <file> a signed-in session from \`portolan auth login\``;

/** Help for one command, shown by `portolan <command> --help`. */
export const COMMAND_HELP: Record<string, string> = {
  init: `portolan init [dir] [options]

Create .portolan/ with a config, a site policy, a map directory, and skills.

Options:
  --site <name>          site name (default: from config)
  --url <url>            app URL: the config's baseUrl, and its host goes in the
                         policy's allow list
  --login <page>         the sign-in page (a path on --url, or a full URL); saves
                         a recipe beside .portolan/state/auth.json, without signing in
  --fill <Label=ENV>     a field to fill from an env var (repeatable), e.g.
                         --fill Email=APP_USER --fill Password=APP_PASSWORD
  --submit <name>        the submit button's name (default: one that reads like it)
  --script <file>        a module whose default export signs in: async (page) => {}
  --wait-for <path|css>  what signed in looks like
  --force                overwrite files that already exist

Then check it with: portolan doctor --site`,

  migrate: `portolan migrate [dir]

Move a legacy root layout into .portolan/.`,

  serve: `portolan serve [options]

Start the HTTP and MCP server.

Options:
${CONFIG_FLAG}
  --host <host>          interface to bind
  --port <n>             port to listen on
  --database <path>      SQLite session store
  --maps <dir>           maps directory`,

  mcp: `portolan mcp [options]

Serve MCP over stdio, for an MCP client to spawn.

Options:
${CONFIG_FLAG}
  --headed               show the browser window
  --watch                open a Chrome window you can watch and click, starting on
                         a live view of every tool call at http://127.0.0.1:4300;
                         the window stays open until the server exits
                         (or set PORTOLAN_WATCH=1)
  --watch-port <n>       port for the live view; implies --watch
  --headless             with --watch, keep Chrome hidden and use only the live view`,

  auth: `portolan auth <login|refresh|status> [options]

login    sign in and save the session for --storage-state: with a person at a
         browser, or unattended with --fill/--script
refresh  replay the recipe saved by an unattended login and replace the session
status   list environment profiles and whether a session is saved, with the
         token's expiry when one can be read (--storage-state <file> for one file)

Options (login):
  --url <url>            sign-in page
  --out <file>           where to save the session
  --env <name>           use a named environment from the config
  --profile <name>       profile within that environment
  --fill "role:Label=ENV"  fill a field from an environment variable (repeatable);
                         the value is read from ENV or the file ENV_FILE points to,
                         and is never printed or stored
  --submit "<button>"    the submit button's name (default: a button that reads like one)
  --script <file.mjs>    instead of --fill: a module whose default export is
                         async (page) => void and leaves the page signed in
  --wait-for <path|css>  signed in once the URL reaches this path or this element
                         shows; without it a terminal asks you to press Enter, and
                         elsewhere the URL must leave the page the start URL landed on
  --timeout-ms <n>       how long to wait for a person to sign in (default 300000)
  --chrome <path>        Chrome binary
${CONFIG_FLAG}

Options (refresh):
  --out <file>           the session to replace (or --env/--profile)
  --wait-for <path|css>  signed in once this path or element shows; saved in the recipe
  --chrome <path>        Chrome binary

A recipe is saved beside the session as <file>.recipe.json (env var names only).
map build and verify with that --storage-state refresh the session once and retry
an op that failed because the session lapsed.`,

  map: `portolan map <auto|build|update|status|coverage|record|capability> [traces...] [options]

auto      map the app in one go: sign in from the recipe if the session lapsed,
          discover --url (default baseUrl), record a run for each gap in a browser
          that refuses writes, then build from both, verify, and publish. Options:
          --url, --start "<cmd>", --max-pages, --max-gaps N, --wait-for, --settle-ms,
          --traces-dir, --storage-state, --chrome, --headed, --json
build     discover --url and/or compile traces into a draft map; --verify and
          --publish turn verified ops into a new map version
update    same as build, reconciled against the existing map
status    where the loop stands: version, coverage, uncompiled traces, the last build's
          failures grouped by reason, auth expiry, and the next command (--json)
record    --gaps: record a one-click run for each missing capability, without an agent loop
          (--kind button,link  --only id,id  --max N; needs --base-url or a map). Clicks
          run in a browser that refuses writes; a control that sends one is excluded
          as a write until you run: portolan policy allow-write "<label>" (--writes: all)
coverage  print mapped vs missing capabilities (--json for machine output;
          --older-than 7d lists entries no crawl has seen recently;
          --diff <v3|git-ref> [--fail-on missing,stale] [--markdown file] shows what changed
          since a published version or a git ref, and exits 1 on a listed regression)
capability add|set   record a capability manually (--page --name --kind button|form
          --status missing|excluded --reason, or --id --status for set)

Options (build, update):
  --site <name>          site name (default: from config)
  --maps <dir>           maps directory
  --url <url>            entry URL for DOM discovery; repeat for several entry points
  --routes <file>        routes the app has (one path per line, or a JSON array)
  --routes-from <fw>     read the route table from source: react-router, next, sveltekit
  --src <dir>            source directory for --routes-from (default src)
  --base-url <url>       origin to verify against (default: --url origin)
  --max-pages <n>        pages to crawl
  --state <id>           (update) re-crawl and re-verify only this state (repeatable;
                         a parameterized state needs a --params set for its opener)
  --exclude <pattern>    capability name to leave unmapped (repeatable)
  --trace <file>         a recorded trace (repeatable; or pass files directly)
  --traces-dir <dir>     directory holding traces.jsonl
  --outcome-checks <f>   JSON {op name: read op that proves the write}
  --params <file>        parameter sets per op, three or more each
  --start "<cmd>"        command that starts the app before the build
  --verify               run every op on a fresh session
  --concurrency <n>      reads verified at once, each in its own context (default 4)
  --reverify             re-verify ops already verified against this app build
  --app-version <v>      the app build (default: a hash of the HTML at --base-url)
  --verify-writes        also verify writes (they run for real)
  --no-infer-post        do not propose postconditions from recorded runs
  --require-post         do not verify a ui op that has no postcondition
  --allow-cost           also verify ops whose run fired a cost or destructive request
  --no-dedupe            keep a layout control seen on many pages as one entry per page
  --publish              publish verified ops (needs --verify)
  --require-complete     fail while any capability is missing or stale
  --strict               with --require-complete, also fail on unavailable controls
  --wait-for <css|text=…>  what every ready page shows, for pages that go quiet
                         before their content arrives (also map record; config
                         "waitFor")
  --settle-ms <n>        how long a page gets to go quiet (default 8000; config
                         "settleMs")
${BROWSER_FLAGS}
${CONFIG_FLAG}`,

  policy: `portolan policy allow <host...> [options]

Add hosts to a site's egress allow list (policies/<site>.json). A request to any
other host is refused.

Options:
  --site <name>          site name (default: from config)
${CONFIG_FLAG}

Rules for what must not be mapped or run unattended live in the same file:
  "rules": [{ "category": "cost", "request": "POST */ask/stream*", "reason": "LLM call" },
            { "category": "destructive", "label": "\\b(archive|unpublish)\\b" },
            { "category": "disabled_by_design", "label": "^(Prev|Send)$" }]
A rule matches a control's label, or a request its run fired. cost and
destructive rules keep an op out of verification unless --allow-cost is passed.
Delete, remove, discard, clear, reset, purge, erase and wipe are built in.
disabled_by_design excludes a control only while it is disabled.`,

  verify: `portolan verify --map <file> --params <file> [options]

Run a map's ops on a fresh session and report which pass.

Options:
  --map <file>           map to verify (required)
  --params <file>        parameter sets per op, three or more each (required)
  --op <name>            verify only this op (repeatable)
  --base-url <url>       origin to verify against
${BROWSER_FLAGS}
${CONFIG_FLAG}`,

  "export-skills": `portolan export-skills --map <file> [options]

Export a portolan-<site> skill from a map.

Options:
  --map <file>           map to export (required)
  --out <dir>            output directory (default: skills dir from config)
  --trace <file>         a successful trace to mine recipes from (repeatable)
  --gotcha <text>        a gotcha to record (repeatable)
${CONFIG_FLAG}`,

  doctor: `portolan doctor [options]

Diagnose the browser, config, and clients.

With --site, also check the site the way a build sees it: sign in twice from
the saved recipe, load baseUrl in a read-only browser, and report where it
landed, its controls, requests still pending, hosts the policy blocks, and the
session's expiry. Nothing is clicked and no write is sent.

Options:
  --site [name]          check a site (default: the config's site)
  --storage-state <file> the session (default: PORTOLAN_STORAGE_STATE, then config)
  --base-url <url>       the page to load (default: the config's baseUrl)
  --headed               show the browser, sign-in included
  --wait-for, --settle-ms  as for map build (default: from config)
  --json                 machine-readable report
${CONFIG_FLAG}`,
};

# Configuration

Portolan reads one JSON file, `.portolan/config.json`. Every option has a
default, so an empty file is valid. The file is read by the `portolan` CLI;
the server and compiler libraries take typed options directly.

## Where the file is found

1. `--config <path>` on the command.
2. `PORTOLAN_CONFIG` (or `QA_CONFIG` for the QA runner) in the environment.
3. `./.portolan/config.json`.
4. `./portolan.config.json`, the pre-`.portolan/` layout, with a deprecation
   notice. `portolan migrate` moves it.

A missing file means the defaults. A file that is not a JSON object, or an
option with the wrong type, is an error with the file path and the key.

Unknown keys are ignored, so a config written for a newer CLI still loads in an
older one.

## Options

| Key | Type | Default | Used by | Meaning |
|---|---|---|---|---|
| `site` | string | `"site"` | `init`, `map`, `export-skills` | Site name; `init` writes `.portolan/policies/<site>.json` and `.portolan/maps/<site>/`. |
| `maps` | string | `".portolan/maps"` | `serve`, `init` | Directory containing `maps/<site>/v<n>.json`. |
| `skills` | string | `".portolan/skills"` | `export-skills`, `init` | Output directory for `portolan-<site>` skills. |
| `policies` | string | `".portolan/policies"` | `init` | Directory containing `<site>.json` egress policies. |
| `database` | string | `".portolan/state/portolan.db"` | `serve` | SQLite path. `:memory:` gives an ephemeral store. |
| `traces` | string | `".portolan/state/traces"` | `mcp`, `serve`, `map` | Recorded traces (JSONL + HAR). `TRACES_DIR` overrides it. |
| `host` | string | `"127.0.0.1"` | `serve` | Listen address. |
| `port` | integer ≥ 0 | `4200` | `serve` | Listen port. `0` asks the OS for one. |
| `baseUrl` | string | unset | `map`, `verify` | Live site origin, used when `--url` / `--base-url` is not passed. |
| `chrome` | string | unset | `map`, `verify` | Chrome binary. Unset means `CHROME_PATH`, then the usual install paths. |
| `storageState` | string | unset | `map`, `verify`, `mcp`, `serve` | Playwright storage state for pages behind auth. `PORTOLAN_STORAGE_STATE` overrides it. |
| `settleMs` | integer | 8000 | `map`, `doctor --site`, `mcp`, `serve` | How long a page gets to go quiet before it is captured. Raise it for slow pages; `0` captures at once. `--settle-ms` overrides it. |
| `waitFor` | string | unset | `map`, `doctor --site`, `mcp`, `serve` | What every ready page shows, for an app whose pages go quiet before their content arrives: a CSS selector, or `text=<words>`. `--wait-for` overrides it. |
| `start` | string | unset | `map` | Command that boots the app, e.g. `"npm run dev"`; used with `--verify`. |
| `headless` | boolean | `true` | `map`, `verify` | Run Chromium headless. `--headed` overrides it to `false`. |
| `sessionTtlMs` | integer ≥ 1 | `1800000` (30 min) | `serve` | Idle time after which a session is closed. |
| `maxOpenSessions` | integer ≥ 1 | `100` | `serve` | A create at the cap returns `429 session_limit`. |
| `cleanupIntervalMs` | integer ≥ 1 | `60000` (60 s) | `serve` | How often the expiry sweep runs. |
| `recoverSessions` | boolean | `true` | `serve` | Close sessions left open by a previous process at startup. |
| `logLevel` | `debug` \| `info` \| `warn` \| `error` | `"info"` | `serve` | Structured log threshold. |

### The `qa` block

`portolan qa init` adds a `qa` block. Its main keys:

| Key | Type | Default | Meaning |
|---|---|---|---|
| `baseUrl` | string | the top-level `baseUrl`, else `http://127.0.0.1:3000` | The app the cases run against. `QA_BASE_URL` overrides it. `qa doctor` warns when it differs from the top-level `baseUrl`. |
| `timeoutMs` | integer ≥ 1 | `15000` | How long a step or check waits before it fails. `qa run --timeout` overrides it. |
| `quietMs` | integer ≥ 0 | `750` | How long a page must stay unchanged before a step's capture. Every step pays it; lower it for a fast local app with no late rendering. |
| `viewport` | object | browser default | `{ "width", "height", "device_scale_factor"?, "is_mobile"? }` for every case. A case's own `viewport` wins. |
| `evidence` | `failures` \| `all` \| `none` | `"failures"` | When a case's evidence folder is written. Screenshot steps save whatever this is. |
| `allowUnverified` | boolean | `false` | Run draft cases. |
| `trustCommitted` | boolean | `false` | Also trust the verification `qa verify` wrote into a committed case file. For CI on a fresh clone; see the QA guide. |
| `repeat`, `verifyRepeat` | integer ≥ 1 | `1`, `3` | Replays per run, and before a case is verified. |

## Example

```json
{
  "site": "store",
  "maps": ".portolan/maps",
  "skills": ".portolan/skills",
  "policies": ".portolan/policies",
  "database": ".portolan/state/portolan.db",
  "traces": ".portolan/state/traces",
  "host": "127.0.0.1",
  "port": 4200,
  "headless": true,
  "sessionTtlMs": 1800000,
  "maxOpenSessions": 100,
  "cleanupIntervalMs": 60000,
  "recoverSessions": true,
  "logLevel": "info"
}
```

`portolan init` writes this file with the defaults for the chosen site. `--url` also sets `baseUrl`; `--login` sets `storageState` to `.portolan/state/auth.json` and saves a sign-in recipe beside it (env var names only), which `doctor --site`, `auth refresh` and the map commands replay.

## Precedence

A command flag beats the config file, which beats the default. For example,
`portolan serve --port 5000` listens on 5000 even when the file says `4200`.

## Environment

These are read in addition to the config file:

| Variable | Default | Meaning |
|---|---|---|
| `PORTOLAN_CONFIG` | `./.portolan/config.json` | Config file, when `--config` is absent. |
| `QA_CONFIG` | `./.portolan/config.json` | Config file for the QA runner, when `--config` is absent. |
| `CHROME_PATH` | auto-detect | Chrome binary, when `chrome` is unset. |
| `PORTOLAN_INSTANCE_ID` | unset | Stable id used to reap a hard-killed predecessor's browsers. |
| `PORTOLAN_AUTH_TOKEN` | unset | Bearer token for `serve`; required for a non-loopback bind unless `PORTOLAN_ALLOW_REMOTE=1`. |
| `PORTOLAN_ALLOW_REMOTE` | unset | `1` opts a non-loopback bind in without a token. |
| `PORTOLAN_<SITE>_<KEY>` | unset | Site-scoped credential, e.g. `PORTOLAN_STORE_API_KEY`. |
| `DATABASE_PATH` | `.portolan/state/portolan.db` | Used by `start.ts` (the bare server process), not `portolan serve`. |
| `TRACES_DIR` | `.portolan/state/traces` | Recorded traces for `mcp`, `serve`, and `map`. |
| `PORTOLAN_STORAGE_STATE` | unset | Playwright storage state for authenticated pages. |
| `PORT` / `HOST` | `4200` / `127.0.0.1` | Used by `start.ts`, not `portolan serve`. |

## Sync

`sync` tells `map sync` which pages a changed file affects.

```json
{
  "sync": {
    "src": "src",
    "routesFrom": "react-router",
    "paths": { "src/components/admin/**": ["admin_*"] }
  }
}
```

`paths` maps a source glob to state ids (globs allowed). `routesFrom` (`react-router`,
`next`, `sveltekit`) reads the route table under `src` so a changed route file affects its
own page.

## Site policy

`.portolan/policies/<site>.json` controls what a site may reach and what must not
be mapped or run unattended.

```json
{
  "site": "app",
  "allow": ["localhost:5173", "localhost:8000"],
  "rules": [
    { "category": "cost", "request": "POST */ask/stream*", "reason": "LLM call" },
    { "category": "destructive", "label": "\\bdelete\\b" },
    { "category": "dev-only", "label": "^Open Tanstack query devtools$" }
  ],
  "writes": ["New Title"]
}
```

- `allow` is default-deny. `portolan init --url <app>` seeds it, and
  `portolan policy allow --site app localhost:8000` adds hosts.
- A rule matches a control's accessible name (`label`, a regex), a request its
  recorded run fired (`request`, a method and a URL glob), or both.
- A control that matches is `excluded` in `capabilities.json` with the reason
  `category: reason`. The shipped rules cover sign-out, delete, billing, and page
  chrome; yours are added to them.
- A recorded op whose run fired a `cost` or `destructive` request is marked
  `write` (or `irreversible` for a `ui` op) and is not verified unless
  `map build --allow-cost` is passed.
- `writes` lists controls, by capability id or exact label, whose writes
  `map record --gaps` may record. It clicks every other control in a browser
  that refuses writes, and excludes one that sends a write as `category: write`
  with the request it tried. `portolan policy allow-write --site app "New Title"`
  adds one.

## Not in the config file

These are programmatic options, passed to `createServer` by a host:

| Option | Default | Meaning |
|---|---|---|
| `store` | required | A `SessionStore`. The server never creates or closes it. |
| `maps` | unset | A `MapStore`; enables `GET /v1/sites/:site/health` and the MCP surface. |
| `executor` | `notReadyExecutor` | The op executor. |
| `canary` | unset | A `CanaryScheduler`, started and stopped with the server. |
| `browsers` | new registry | `BrowserRegistry` for session-owned engines. |
| `substrateFactory` | unset | Creates the browser substrate for `view`, `act`, and `read`. |
| `ledger` | the store's SQLite ledger | The write idempotency ledger. |
| `traceStore` | unset | A `TraceStore` for fallback and explore traces. |
| `logger` | `false` | Fastify's request log. |
| `log` | unset | A structured `Logger` for lifecycle events. |

They are not config keys because they are live objects, not data: a config file
cannot name a function or a database handle.

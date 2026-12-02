# @abubakarsiddiik/portolan

The `portolan` command.

## Run

```bash
pnpm --filter @abubakarsiddiik/portolan build
node packages/cli/dist/bin.js --help
```

## Commands

### `portolan init [dir]`

Writes `.portolan/config.json`, `.portolan/policies/<site>.json`, the
`maps/<site>/` and `skills/` directories, and the `portolan-map` and `portolan`
skills. Existing files are kept unless `--force` is passed.

Options: `--site <name>`, `--url <app url>` (the config's `baseUrl`; its host
goes in the policy's allow list), `--force`.

To sign in without a person, add `--login <sign-in page>` (a path on `--url`)
with `--fill Label=ENV_VAR` (repeatable), `--submit <button>` and `--wait-for
<path|css>`, or `--script <file>`. Init saves the recipe beside
`.portolan/state/auth.json` and points `storageState` at it; it holds env var
names, never values, and does not sign in. `doctor --site` does.

### `portolan map auto`

Maps the app in one go: signs in again from the saved recipe if the session
lapsed, discovers `--url` (default: the config's `baseUrl`), records a run for
each control the crawl could not map in a browser that refuses writes, then
builds from the crawl and the runs, verifies, and publishes. It prints the
coverage, the controls excluded as writes with the `policy allow-write` command
to opt one in, and what to run next.

Options: `--site`, `--url`, `--max-pages <n>`, `--max-gaps <n>`, `--wait-for
<css|text=…>`, `--settle-ms <n>`, `--storage-state`, `--headed`, `--json`.

The full loop, one step at a time, is `map build`, `map record --gaps`, `map
build --verify --publish`; see the CLI reference.

### `portolan serve`

Starts the HTTP and MCP server from the config.

Options: `--config <path>`, `--host`, `--port`, `--database`, `--maps`.
`SIGINT` and `SIGTERM` close the server and the database.

### `portolan mcp`

Serves MCP over stdio for a client that spawns the process. It prints nothing
on stdout except protocol frames. Reads `MAPS_DIR` and `DATABASE_PATH`, then
the config file. This is the command every install snippet uses.

### `portolan verify`

Verifies a map's ops on a fresh session. Each op needs at least three param
sets; an op without one is reported unverified, and the command exits `1`.

Options: `--map <path>`, `--params <path>` (required), `--op <name>`
(repeatable), `--base-url <url>`, `--chrome <path>`, `--headed`.

The params file is a JSON object:

```json
{ "search": [{ "query": "tee" }, { "query": "mug" }, { "query": "cap" }] }
```

### `portolan export-skills`

Exports a `portolan-<site>` skill from a map. Recipes are mined from any
`--trace` files; `--gotcha` adds a line under Gotchas.

Options: `--map <path>` (required), `--out <dir>` (default `skills`),
`--trace <path>` (repeatable), `--gotcha <text>` (repeatable).

### `portolan doctor [--site] [--json]`

Diagnoses the local install:

| Check | What it looks for | Status when missing |
|---|---|---|
| `node` | Node 22.12 or newer | fail |
| `browser` | `CHROME_PATH`, then Chrome/Chromium; runs `--version` | fail |
| `config` | `PORTOLAN_CONFIG`, else `./.portolan/config.json`; must parse as a JSON object | fail if invalid, warn if absent |
| `clients` | Claude Desktop, Claude Code, Cursor, VS Code, Gemini CLI, Codex; does any name `portolan`? | warn |

`--site [name]` checks the site the way a build sees it. Nothing is clicked and
no write is sent.

| Check | What it looks for | Status when wrong |
|---|---|---|
| `base-url` | `baseUrl` in the config | fail |
| `sign-in` | the recipe signs in, twice (a build signs in again mid-run) | fail; warn for a session with no recipe |
| `session` | the session's expiry; a refresh token that rotates on every use | warn when it rotates: one process per session |
| `page` | `baseUrl` lands signed in, settles, and has controls in the accessibility tree | fail on the sign-in page; warn when loading, empty, or read from the DOM |
| `egress` | every host the page calls is in the policy's allow list | warn, with the `policy allow` command |

When nothing fails, it prints the `map auto` command to run next.

## Exit codes

`0` success (warnings allowed), `1` a command failed, `2` an unknown command.

## Config

`portolan.config.json`, merged over defaults. Every option is documented with
its default in [docs/CONFIG.md](../../docs/CONFIG.md).

The short version:

```json
{
  "site": "site",
  "maps": "maps",
  "skills": "skills",
  "policies": "policies",
  "database": "portolan.db",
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

`baseUrl` and `chrome` are optional. An unknown key is ignored so a newer
config does not break an older CLI.

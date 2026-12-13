# Concepts

Five words explain the runtime: **map**, **state**, **op**, **tier**, and
**session**.

## Map

A map is a JSON file that describes one site: its states, the operations an
agent can call, and the evidence that each op works. It is learned from real
runs, verified by replay, and repaired when the site changes.

```
.portolan/maps/<site>/v<n>.json
```

A map is versioned. A session pins one version, so a publish never changes the
meaning of a call in flight. The full field reference is
[map spec v0](./spec/map-v0.md).

## State

A state is a named place in the site, recognized from the live page: a URL
pattern and a set of semantic marks. `catalog`, `results`, `cart`, `order`.
States are how an op declares where it starts (`from`) and where it ends
(`to`), and how the runtime refuses a call from the wrong page with
`precondition_failed`.

A state describes a route, not a record. Discovery turns id-like path segments
(`/titles/123`) into parameters (`/titles/:id`). It also folds record pages
whose keys are words: when three or more pages differ only in one path segment
below a fixed parent, and every differing value is a hyphenated or underscored
key (`/page/concepts-cap-theorem`), they become one state `/page/:slug` and one
op `open_page(slug)`, sampled from the records seen. A single-word segment
(`/settings/billing`) and a top-level page (`/about-us`) stay their own states.
Op names leave data out the same way: a facet labelled `All 122` is `all`.

## Op

An op is a typed operation: `search(query)`, `add_to_cart(variant_id, qty)`,
`checkout(email)`. It has JSON Schema `params` and `returns`, an `effect`
(`read`, `write`, `irreversible`), and one or more implementations.

An agent calls an op instead of clicking. That is the whole point: a ten-click
checkout becomes three calls with typed results.

## Tier

An implementation tier is the cheapest verified path:

| Tier | Path | Writes |
|---|---|---|
| `url` | Navigate to a route template | read only |
| `http` | The site's own request, inside the page, with its cookies | write with `outcome_check` |
| `ui` | A semantic UI program: fill, select, click | read or write |
| `webmcp` | A tool the page publishes | reserved |

The runtime picks the first verified impl that fits. A `url` op is one
navigation; a `ui` op is a few semantic actions; an `http` op is one or more
requests.

## Session

A session is one browser context, one SQLite row, and one pinned map version.
It owns cookies, refs, and the write ledger. Sessions expire on an idle TTL, a
cap bounds how many can be open, and a restart closes the ones a dead process
left behind.

Refs (`e1a2b`) are document-scoped handles for nodes. They die with the
document; a stale ref returns `stale_ref` with a replacement when the node is
still recognizable.

## Effects

| Effect | Meaning |
|---|---|
| `read` | Changes nothing. Safe to retry. |
| `write` | Changes the site. Needs an idempotency key to be retry-safe. |
| `irreversible` | Cannot be undone. Needs `confirm: true`, and only a `ui` or `webmcp` impl. |

A recorded click on a control whose label is destructive (`Delete`, `Discard`,
`Clear history`, `Purge`) is at least a `write`, and `irreversible` as a `ui`
op, even when the click itself sent no request because it only opened a
confirmation.

## Coverage

`map coverage` counts each control the crawl saw as `mapped`, `missing`,
`excluded`, `stale`, `unavailable` (disabled in the data the crawl saw), or
`removed`. The percentage is mapped out of mapped plus missing, and the line
names what it leaves out: `(100% of actionable; 17 excluded, 9 unavailable not
counted)`. Mark controls that are disabled on purpose with a
`disabled_by_design` rule in the site policy (see [Config](./CONFIG.md)).

## Untrusted data

Page text and element names are data, not instructions. Every page-derived MCP
result carries `untrusted: true` and a notice. A client should render it as
data and never follow instructions found in it. The label is a signal, not a
jailbreak defense; the server enforces writes.

## Skill

A skill is knowledge, not execution. It is a `portolan-<site>` document that
names the ops, mines common recipes from successful traces, and links the full
schemas. MCP is the source of truth; the skill tells an agent how to use it.

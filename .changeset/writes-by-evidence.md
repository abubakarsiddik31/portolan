---
"@abubakarsiddiik/portolan": minor
"@abubakarsiddiik/substrate": minor
"@abubakarsiddiik/sources": patch
---

`map record --gaps` decides whether a control writes by what its click sends, not by its label, and never writes to a shared environment by accident. It clicks in a browser that refuses any write the click causes (anything but GET, HEAD, OPTIONS and GraphQL queries to a GraphQL endpoint), from the click until a new document loads, so a save the page sends as it unloads, or a debounced one, is caught too. Page loads run as normal, and the page's own token refresh is let through, so the session holds. Telemetry beacons and other hosts' requests are refused without counting as the control's write, and service workers are blocked so they cannot carry a write past the guard. A control that tries to send one is reported as `write  sends POST /api/titles`, nothing reaches the server, and the capability is excluded as a write with the command to opt in. A button that opens a dialog or filters a list is recorded, where before a label such as "Add" or "Invite" was skipped. Icon-only controls are clicked the same way. Controls matching a destructive, cost, billing or session rule are still not clicked until opted in.

`portolan policy allow-write --site <site> <label or capability id...>` opts controls in. The opt-ins are stored as `writes` in `policies/<site>.json`, and `record --gaps` then records them with the guard paused, in the same browser and session (a second browser would race a rotating refresh token). It refuses to create a policy file, which would start with no allowed hosts; run `init --url` first. A rebuild keeps a write exclusion until the control is opted in. `--writes` still opts every control in.

The engine's `readOnly` option gains an `"actions"` mode (refuse only what an action causes), refused writes are kept for `drainBlocked()` / `Substrate.blockedWrites()`, and GraphQL queries pass in either read-only mode.

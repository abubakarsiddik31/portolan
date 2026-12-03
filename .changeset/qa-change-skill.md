---
"@abubakarsiddiik/qa": minor
"@abubakarsiddiik/portolan": minor
---

Add the `portolan-qa-change` playbook skill, installed by `qa init`, and finish change QA. `qa change exec`, `qa change import` and `qa change tools` mirror the MCP tools, and `qa api generate` takes `--for-change ID` or `--operations a,b`. A run linked to a record now takes the worst result per condition, so one failing case among several passing ones can no longer read as a pass. Documents the model in QA.md and the guide, with ADR-012.

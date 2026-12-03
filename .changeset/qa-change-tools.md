---
"@abubakarsiddiik/qa": minor
"@abubakarsiddiik/portolan": minor
---

Harness the project's own test tools from a change record. Declare named tools in `qa.tools` (no shell, working directory confined to the project, environment allowlist, scrubbed logs). `qa_tools` lists them, `qa_exec` runs one and `qa_import` ingests a JUnit file; both attach the result to a change record as evidence for the conditions the agent names. A run with no tests, or only skipped tests, is an error rather than a pass.

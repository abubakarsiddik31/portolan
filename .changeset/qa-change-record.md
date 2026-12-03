---
"@abubakarsiddiik/qa": minor
"@abubakarsiddiik/portolan": minor
---

Add change QA records. `qa_change_start`, `qa_change_update`, `qa_change_status`, `qa_change_verdict` and `qa_change_record` (and `portolan qa change ...`) let an agent test one feature or fix and keep a durable record: acceptance criteria, risk-tagged test conditions, checks read from real runs, findings, exploratory notes and a verdict. The verdict is computed from exit criteria in code, so a manual note cannot prove a high-risk condition, a fix needs a passing re-run, and a failing condition needs a finding.

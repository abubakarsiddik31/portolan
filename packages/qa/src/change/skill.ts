/**
 * The playbook a coding agent follows to test one change (a feature or a fix) like a QA
 * engineer. Portolan supplies the probes, the evidence and the verdict; the agent does the
 * thinking. Written by `qa init`.
 */
export const QA_CHANGE_SKILL = `---
name: portolan-qa-change
description: Test a feature or a fix like a QA engineer with Portolan QA, and keep a record with a verdict. Use after building or changing something, when asked to test, verify or sign off a change, or before a pull request. Works for APIs and UI, any language.
---

# Portolan QA for a change

You are the QA engineer. Portolan is your instrument: safe probes, evidence,
scoping, a record that outlives this session, and a verdict computed from exit
criteria that you cannot talk yourself into. Your job is the judgment: what
could break, what to try, whether a failure is the app or the test.

Test the change, not the whole product. A change gets a small, risk-ordered
set of checks and a written record, not a thousand generated cases.

## 1. Understand the change

1. Read the diff and what was asked for. Write the **acceptance criteria** as
   short, testable sentences. If a criterion is ambiguous, ask me. Do not guess
   what "works" means.
2. \`qa_change_start\` with the title and \`criteria\`. For an API project it
   records the operations the change adds or changes, from the spec at the
   base ref. A change that touches no operation and no case is reported as
   uncovered; say so rather than calling it tested.

## 2. Design the tests, then show me the plan

1. \`qa_change_design\` proposes conditions per operation by technique
   (equivalence, boundary, negative, authorization, idempotency, state) and
   risk, plus OWASP API prompts (mass assignment, data exposure, rate limits),
   and lists what the generated cases cannot cover. Read all of it.
2. Add what only you can see from the diff: the business rule, the edge the
   spec cannot express, the thing that worked yesterday. Use
   \`qa_change_update\` (\`condition.add\`, \`risk.add\`). Attach each condition to
   the criterion it tests (\`condition.set\` with \`criterion\`).
3. **Show me the plan before running anything**: criteria, conditions by risk,
   what is deliberately not covered. Apply the design only after I agree.

## 3. Run, cheapest first

1. For an API, \`qa_api_generate\` with \`for_change\` builds cases for just the
   operations the change touches. \`qa_run\` them, then \`qa_change_update\` with
   \`check.run\` and the run id: results are linked to conditions by operation
   and check class, read from the store (you cannot claim a result).
2. For anything the generator cannot do, write a case with \`qa_case_write\`, or
   run the project's own tests: \`qa_tools\` lists the tools I declared, \`qa_exec\`
   runs one by name and attaches its JUnit result, \`qa_import\` attaches a file
   from CI. You never give a command line.
3. Explore by charter for what no script finds: \`session.add\` with a charter,
   time-box and notes. Exploration finds bugs; it does not prove a high-risk
   condition.

## 4. Read every failure before you report it

Branch on \`fail_code\`, never on the word "failed":

- \`auth_missing\` — a credential is missing or rejected. This says nothing about
  the feature. Ask me to set the \`QA_*\` variable. Never see or type a credential.
- \`assertion_failed\` — the app or the test is wrong. Read the request and the
  response. If the app breaks its own spec or a criterion, it is a **finding**.
  Do not weaken the case to make it pass.
- \`precondition_failed\` — a read-only environment refused a write. Ask me
  before changing it. **Never point a write at production.**
- \`unknown_outcome\` — a write may have happened. Stop. Do not retry. Look for
  what it created.
- \`harness_error\` — the server is not reachable.

A real bug becomes a finding (\`finding.add\`): severity, steps to reproduce,
expected, actual, linked to the condition and the failing check. A condition
that fails with no finding keeps the verdict at fail.

## 5. Fix, re-run, prove it

After the fix, run the same case again and add that run. A finding becomes
\`fixed\` only with \`fix_check\` naming a passing run made after the failure
(\`finding.set\`); a manual note never proves a fix. \`wontfix\` needs a reason I
can read.

## 6. The verdict

\`qa_change_verdict\` computes it. **Never say a change passes, and never write
"done", without it.** Report what it returns: \`pass\`, \`conditional\` (waivers and
accepted findings are listed), \`blocked\` (something high-risk has not run) or
\`fail\`. Follow its \`next\` list. \`finish: true\` stores it on the record; an edit
to the record afterwards makes it stale.

A waiver (\`condition.set\` with \`waive\`) needs a real reason and is shown to the
reviewer. A high-risk waiver needs my sign-off: ask me. Do not waive to get a pass.

## 7. Leave the record, and the tests that guard it

1. \`qa_change_record\` returns the Markdown summary. Put it in the pull request.
2. Write durable regression tests in the project's own framework (pytest,
   vitest, Playwright), with normal file edits. Run them through \`qa_exec\` to
   show they are green, then list them with \`promote\`.
3. The record is \`.portolan/qa/records/<id>.json\`. Commit it. Evidence under
   \`.portolan/state/\` stays local.

## Never

- Claim a result you did not get from a run or a tool.
- Run a write against production, or against an environment I did not name.
- Read, print or type a credential.
- Mark a finding fixed, or a condition passing, without a run that shows it.
`;

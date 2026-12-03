import { z } from "zod";

/**
 * A QA record: what one change needs tested, what was run, what was found, and a
 * verdict. It is the agent's memory across sessions and the reviewer's summary of
 * the work, so it is plain JSON in the repo (`.portolan/qa/records/<id>.json`).
 */

export const LEVELS = ["critical", "high", "medium", "low"] as const;
export type Level = (typeof LEVELS)[number];

/** Test-design techniques (ISTQB names where they exist). */
export const TECHNIQUES = [
  "equivalence",
  "boundary",
  "state",
  "negative",
  "authz",
  "idempotency",
  "error-handling",
  "concurrency",
  "exploratory",
  "regression",
  "non-functional",
] as const;
export type Technique = (typeof TECHNIQUES)[number];

const text = z.string().trim().min(1).max(2_000);
const shortText = z.string().trim().min(1).max(300);
const timestamp = z.string().min(1);

export const CriterionSchema = z.object({ id: z.string().min(1), text }).strict();

export const RiskSchema = z
  .object({
    id: z.string().min(1),
    area: shortText,
    likelihood: z.enum(LEVELS),
    impact: z.enum(LEVELS),
    rationale: text,
  })
  .strict();

export const WaiverSchema = z
  .object({
    reason: z.string().trim().min(10).max(1_000),
    by: z.enum(["agent", "user"]),
    at: timestamp,
  })
  .strict();

/** The check classes of the API suite; a condition names one so a run can be linked to it. */
export const CHECK_CLASS_NAMES = [
  "happy",
  "invalid",
  "auth",
  "stream",
  "structured",
  "lifecycle",
  "idempotency",
  "authz",
] as const;

export const ConditionSchema = z
  .object({
    id: z.string().min(1),
    statement: text,
    technique: z.enum(TECHNIQUES),
    risk: z.enum(LEVELS),
    source: z.enum(["criterion", "diff", "guideline", "agent"]),
    criterion: z.string().min(1).optional(),
    /** The API operation this tests, and the check class that tests it. */
    operation: z.string().min(1).optional(),
    class: z.enum(CHECK_CLASS_NAMES).optional(),
    /** `blocked`: cannot be run yet (no environment, no data). `planned` is the default. */
    status: z.enum(["planned", "blocked"]),
    note: shortText.optional(),
    waiver: WaiverSchema.optional(),
  })
  .strict();

export const CheckSchema = z
  .object({
    id: z.string().min(1),
    /**
     * `case`: a Portolan case result read from the store. `tool` and `import`: an external
     * test tool's result, parsed by Portolan. `manual`: the agent says what it saw; it never
     * proves a high-risk condition.
     */
    kind: z.enum(["case", "tool", "import", "manual"]),
    ref: z.string().min(1),
    status: z.enum(["pass", "fail", "error", "skip"]),
    conditions: z.array(z.string().min(1)),
    summary: z.string().max(1_000),
    at: timestamp,
  })
  .strict();

export const FindingSchema = z
  .object({
    id: z.string().min(1),
    severity: z.enum(LEVELS),
    title: shortText,
    steps: z.array(text).max(30),
    expected: text,
    actual: text,
    status: z.enum(["open", "fixed", "wontfix"]),
    condition: z.string().min(1).optional(),
    check: z.string().min(1).optional(),
    /** A fixed finding names the passing check that shows it. */
    fix_check: z.string().min(1).optional(),
    note: text.optional(),
    at: timestamp,
  })
  .strict();

export const SessionSchema = z
  .object({
    id: z.string().min(1),
    charter: text,
    minutes: z.number().int().min(1).max(600).optional(),
    notes: z.array(text).max(100),
    at: timestamp,
  })
  .strict();

export const VerdictStateSchema = z.enum(["pass", "conditional", "blocked", "fail"]);
export type VerdictState = z.infer<typeof VerdictStateSchema>;

export const VerdictSchema = z
  .object({
    state: VerdictStateSchema,
    reasons: z.array(z.string()),
    missing: z.array(z.string()),
    signoff_needed: z.boolean(),
    /** Hash of the record when this verdict was issued; a changed record makes it stale. */
    record_sha: z.string().min(1),
    commit: z.string().optional(),
    at: timestamp,
  })
  .strict();

export const RecordSchema = z
  .object({
    schema: z.literal(1),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    title: shortText,
    created: timestamp,
    updated: timestamp,
    scope: z
      .object({
        base: z.string().optional(),
        files: z.array(z.string()),
        /** API operations the change adds, changes or removes, from the spec. */
        operations: z
          .object({
            source: z.enum(["git", "state"]),
            added: z.array(z.string()),
            changed: z.array(z.string()),
            removed: z.array(z.string()),
          })
          .strict()
          .optional(),
      })
      .strict(),
    criteria: z.array(CriterionSchema),
    risks: z.array(RiskSchema),
    conditions: z.array(ConditionSchema),
    checks: z.array(CheckSchema),
    findings: z.array(FindingSchema),
    sessions: z.array(SessionSchema),
    /** Regression tests that now guard the feature: case ids or paths in the project's own tools. */
    promoted: z.array(z.string().min(1)),
    verdict: VerdictSchema.optional(),
  })
  .strict();

export type Criterion = z.infer<typeof CriterionSchema>;
export type Risk = z.infer<typeof RiskSchema>;
export type Condition = z.infer<typeof ConditionSchema>;
export type Check = z.infer<typeof CheckSchema>;
export type Finding = z.infer<typeof FindingSchema>;
export type Session = z.infer<typeof SessionSchema>;
export type Verdict = z.infer<typeof VerdictSchema>;
export type QaRecord = z.infer<typeof RecordSchema>;

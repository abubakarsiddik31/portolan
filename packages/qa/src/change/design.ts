import { inferChains } from "../api/lifecycle.js";
import type { ApiOperation, ApiSpec, JsonSchema } from "../api/openapi.js";
import type { Op } from "./ops.js";
import type { Level } from "./types.js";

/**
 * A first test design for the operations a change touches, from the spec alone: the
 * techniques a tester would apply, each with a risk. It is a proposal. The agent adds
 * what only the acceptance criteria can say, drops what does not apply, and shows the
 * plan before running anything.
 *
 * The risk is a stated heuristic, not a guess: writes, public writes, sensitive names
 * and object ids raise it; the reason goes in the statement so it can be argued with.
 */

const SENSITIVE_PATH =
  /(auth|login|logout|password|token|secret|payment|billing|invoice|checkout|admin|role|permission|invit|credential)/i;
const SENSITIVE_FIELD = /(password|secret|token|ssn|card|cvv|api[_-]?key|hash|salt|private)/i;
const MASS_ASSIGN = ["role", "is_admin", "owner_id", "user_id", "account_id", "status"];
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const LEVELS: Level[] = ["low", "medium", "high", "critical"];

export type ProposedCondition = Extract<Op, { op: "condition.add" }>;

export function label(op: ApiOperation): string {
  return `${op.method} ${op.path}`;
}

/** Names of the properties a schema declares, two levels deep. Enough to spot a sensitive one. */
function propertyNames(schema: JsonSchema | undefined, depth = 2): string[] {
  if (schema === undefined || depth < 0) return [];
  const names: string[] = [];
  const properties = schema.properties;
  if (properties !== null && typeof properties === "object") {
    for (const [name, child] of Object.entries(properties as Record<string, unknown>)) {
      names.push(name);
      if (child !== null && typeof child === "object") {
        names.push(...propertyNames(child as JsonSchema, depth - 1));
      }
    }
  }
  const items = schema.items;
  if (items !== null && typeof items === "object") {
    names.push(...propertyNames(items as JsonSchema, depth));
  }
  return names;
}

function bounded(schema: JsonSchema | undefined): boolean {
  if (schema === undefined) return false;
  const text = JSON.stringify(schema);
  return /"(minimum|maximum|minLength|maxLength|minItems|maxItems|enum|pattern|exclusiveMinimum|exclusiveMaximum)"/.test(
    text,
  );
}

/** Why an operation matters, as a score and the reasons behind it. */
export function riskOf(op: ApiOperation): { level: Level; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  const mutating = MUTATING.has(op.method);

  if (mutating) {
    score += 1;
    reasons.push("it writes");
  }
  if (mutating && !op.secured) {
    score += 1;
    reasons.push("it is a public write");
  }
  if (SENSITIVE_PATH.test(op.path)) {
    score += 1;
    reasons.push("its path concerns auth, money or permissions");
  }
  const fields = [
    ...propertyNames(op.body?.schema),
    ...op.responses.flatMap((r) => propertyNames(r.schema)),
  ];
  if (fields.some((name) => SENSITIVE_FIELD.test(name))) {
    score += 1;
    reasons.push("it handles secret-looking fields");
  }
  if (op.params.some((param) => param.in === "path") && op.secured) {
    score += 1;
    reasons.push("it addresses one object by id");
  }
  if (op.deprecated) score -= 1;

  return { level: LEVELS[Math.max(0, Math.min(3, score))] as Level, reasons };
}

const atLeast = (level: Level, floor: Level): Level =>
  LEVELS.indexOf(level) >= LEVELS.indexOf(floor) ? level : floor;

function why(reasons: string[]): string {
  return reasons.length === 0 ? "" : ` (risk: ${reasons.join(", ")})`;
}

/** The conditions for one operation. Pure and sorted: the same spec gives the same design. */
export function designOperation(op: ApiOperation, chainCreates: boolean): ProposedCondition[] {
  const out: ProposedCondition[] = [];
  const { level, reasons } = riskOf(op);
  const mutating = MUTATING.has(op.method);
  const name = label(op);
  const add = (
    statement: string,
    technique: ProposedCondition["technique"],
    risk: Level,
    klass?: ProposedCondition["class"],
    source: "diff" | "guideline" = "diff",
  ): void => {
    out.push({
      op: "condition.add",
      statement,
      technique,
      risk,
      source,
      operation: op.id,
      ...(klass !== undefined ? { class: klass } : {}),
    });
  };

  if (op.hints.skip !== undefined) return out;

  const success = op.responses.find((r) => /^2/.test(r.status));
  add(
    `${name} with a valid request returns ${success?.status ?? "its documented success"} and a body that matches the spec${why(reasons)}`,
    "equivalence",
    level,
    "happy",
  );

  if (op.body !== undefined || op.params.some((param) => param.in !== "path")) {
    const limits = bounded(op.body?.schema) || op.params.some((param) => bounded(param.schema));
    add(
      `${name} rejects invalid input (a missing required field, a wrong type, a value outside its limits) with 400 or 422 and changes nothing`,
      limits ? "boundary" : "negative",
      mutating ? atLeast(level, "medium") : level,
      "invalid",
    );
  }

  if (op.secured) {
    add(
      `${name} refuses a missing or invalid credential with 401 or 403`,
      "negative",
      mutating ? atLeast(level, "high") : atLeast(level, "medium"),
      "auth",
    );
    if (op.params.some((param) => param.in === "path") || mutating) {
      add(
        `${name} cannot be used by one account to reach or change another account's data`,
        "authz",
        atLeast(level, "high"),
        "authz",
        "guideline",
      );
    }
  }

  if (op.method === "PUT" || op.method === "DELETE") {
    add(
      `repeating ${name} leaves the same state and does not fail the second time`,
      "idempotency",
      level,
      "idempotency",
    );
  } else if (
    op.method === "POST" &&
    op.params.some((p) => p.in === "header" && /idempotency/i.test(p.name))
  ) {
    add(
      `replaying ${name} with the same Idempotency-Key does not repeat the effect`,
      "idempotency",
      atLeast(level, "medium"),
      "idempotency",
    );
  }

  if (chainCreates) {
    add(
      `the resource ${name} creates can be read back, updated, deleted, and is gone afterwards, with no data left behind`,
      "state",
      atLeast(level, "high"),
      "lifecycle",
    );
  }

  if (op.streaming !== undefined) {
    add(
      `${name} streams events in order, ends with a terminal event, and starts within its time limit`,
      "non-functional",
      atLeast(level, "medium"),
      "stream",
    );
  }
  if (op.hints.structured !== undefined) {
    add(
      `${name} returns output that parses and conforms to its schema`,
      "equivalence",
      atLeast(level, "medium"),
      "structured",
    );
  }

  // Guideline checks (OWASP API Security Top 10) that the generated cases do not make.
  const bodyFields = propertyNames(op.body?.schema);
  if (mutating && op.body !== undefined && op.body.schema.additionalProperties !== false) {
    add(
      `${name} ignores or rejects privileged fields it should not accept (${MASS_ASSIGN.slice(0, 4).join(", ")}): no mass assignment`,
      "negative",
      bodyFields.some((n) => MASS_ASSIGN.includes(n)) ? "high" : atLeast(level, "medium"),
      undefined,
      "guideline",
    );
  }
  const exposed = [
    ...new Set(
      op.responses.flatMap((r) => propertyNames(r.schema)).filter((n) => SENSITIVE_FIELD.test(n)),
    ),
  ].sort();
  if (exposed.length > 0) {
    add(
      `${name} never returns secret-looking fields to a caller who should not see them (${exposed.slice(0, 4).join(", ")})`,
      "negative",
      "high",
      undefined,
      "guideline",
    );
  }
  if (mutating && /(login|password|token|invit|reset)/i.test(op.path)) {
    add(
      `${name} limits repeated attempts (rate limit or lockout); needs an environment where that is safe to try`,
      "non-functional",
      "medium",
      undefined,
      "guideline",
    );
  }

  return out;
}

export type Design = {
  proposed: ProposedCondition[];
  /** One note per removed operation: a regression condition, since clients may still call it. */
  removed: string[];
};

/** The design for the operations a change touches, plus one exploratory charter. */
export function designChange(
  spec: ApiSpec,
  scope: { added: string[]; changed: string[]; removed: string[] },
): Design {
  const ids = [...new Set([...scope.added, ...scope.changed])].sort();
  const creates = new Set(inferChains(spec).chains.map((chain) => chain.create.id));
  const proposed: ProposedCondition[] = [];

  for (const id of ids) {
    const op = spec.operations.find((item) => item.id === id);
    if (op === undefined) continue;
    proposed.push(...designOperation(op, creates.has(op.id)));
  }

  for (const id of scope.removed) {
    proposed.push({
      op: "condition.add",
      statement: `${id} is gone as the change says: a call to it fails cleanly (404, 405 or 410), and nothing that depended on it breaks`,
      technique: "regression",
      risk: "medium",
      source: "diff",
    });
  }

  proposed.push({
    op: "condition.add",
    statement:
      "exploring the change for behaviour the spec does not state: odd but legal input, ordering, repeated and concurrent use, and what an error leaks",
    technique: "exploratory",
    risk: "medium",
    source: "guideline",
  });

  return { proposed, removed: scope.removed };
}

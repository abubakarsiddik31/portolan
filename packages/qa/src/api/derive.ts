import {
  type HttpCheck,
  type HttpStep,
  type QaCase,
  requestMutates,
  StreamCheckSchema,
} from "../spec.js";
import { generateValid, mutations, UNIQ } from "./data.js";
import type { ApiOperation, ApiParam, ApiResponse, ApiSpec, JsonSchema } from "./openapi.js";

/** The kinds of check the default suite makes, named after what they catch. */
export const CHECK_CLASSES = [
  "happy",
  "invalid",
  "auth",
  "stream",
  "structured",
  "lifecycle",
  "idempotency",
  "authz",
] as const;
export type CheckClass = (typeof CHECK_CLASSES)[number];

export type Uncovered = {
  operation: string;
  method: string;
  path: string;
  check: string;
  reason: string;
};

export type Derived = {
  cases: QaCase[];
  uncovered: Uncovered[];
};

export type DeriveOptions = {
  /** The spec path to record in each case, relative to the project root. */
  file: string;
  /** A response slower than this fails the happy path. 0 turns it off. */
  latencyMs: number;
  /** Invalid-input cases per operation. */
  maxInvalid: number;
  /**
   * Two environment profiles, A then B, for the authorization checks: B must not
   * reach what A created. Absent, those checks are listed as uncovered.
   */
  profiles?: [string, string];
};

export const DEFAULT_LATENCY_MS = 5000;
export const DEFAULT_MAX_INVALID = 8;

export type Parts = {
  path: string;
  query: Record<string, unknown>;
  headers: Record<string, string>;
  body?: unknown;
  form?: Record<string, string>;
};

export type Built = { ok: true; parts: Parts } | { ok: false; reason: string };

/**
 * The default QA checklist for every operation in the spec, as draft cases.
 *
 * Nothing here is random: the same spec gives the same files, so the cases are
 * reviewed and committed like any other test. What the spec cannot support is
 * returned as `uncovered` with a reason, never dropped.
 */
export function deriveCases(spec: ApiSpec, options: DeriveOptions): Derived {
  const cases: QaCase[] = [];
  const uncovered: Uncovered[] = [];

  for (const skipped of spec.skipped) {
    uncovered.push({
      operation: skipped.id,
      method: skipped.method,
      path: skipped.path,
      check: "all",
      reason: skipped.reason,
    });
  }

  for (const op of spec.operations) {
    const miss = (check: string, reason: string): void => {
      uncovered.push({ operation: op.id, method: op.method, path: op.path, check, reason });
    };

    if (op.hints.skip !== undefined) {
      miss("all", `skipped in the spec: ${op.hints.skip}`);
      continue;
    }

    deriveHappy(spec, op, options, cases, miss);
    deriveInvalid(spec, op, options, cases, miss);
    deriveAuth(spec, op, options, cases, miss);
    deriveStream(op, options, cases, miss);
    deriveStructured(op, options, cases, miss);
  }

  return { cases, uncovered };
}

function deriveHappy(
  _spec: ApiSpec,
  op: ApiOperation,
  options: DeriveOptions,
  cases: QaCase[],
  miss: (check: string, reason: string) => void,
): void {
  // The stream check reads the whole response; a plain happy path would only repeat it.
  if (op.streaming !== undefined) return;

  const built = buildParts(op, { seededOnly: true });
  if (!built.ok) {
    miss("happy", built.reason);
    return;
  }

  // A made-up password cannot sign in, so the accepted path needs real ones.
  const secret = credentialField(op);
  if (secret !== undefined && op.hints.request?.body === undefined) {
    miss(
      "happy",
      `the body has a "${secret}" field: give working credentials in x-portolan-qa.request.body as \${env.QA_*} references`,
    );
    return;
  }

  const expect = happyChecks(op, options);
  const mutating = mutates(op);

  cases.push(
    makeCase(op, options, {
      check: "happy",
      suffix: "happy",
      title: `${label(op)}: a valid request is accepted and the response matches the spec`,
      steps: [{ request: requestOf(op, built.parts) }],
      expect,
      notes: mutating
        ? "Creates or changes data. Nothing here removes it: add a teardown, or let the lifecycle case own the cleanup."
        : undefined,
      tags: mutating ? ["no-cleanup"] : [],
    }),
  );
}

function deriveInvalid(
  _spec: ApiSpec,
  op: ApiOperation,
  options: DeriveOptions,
  cases: QaCase[],
  miss: (check: string, reason: string) => void,
): void {
  const built = buildParts(op, { seededOnly: true });
  if (!built.ok) {
    // The happy path already said why; one reason per operation is enough.
    return;
  }

  const found: { name: string; reason: string; parts: Parts }[] = [];

  if (op.body !== undefined && !op.body.form) {
    const base = built.parts.body;
    if (base !== undefined) {
      for (const item of mutations(op.body.schema, base, {
        recurse: true,
        limit: options.maxInvalid,
      })) {
        found.push({
          name: item.name,
          reason: item.reason,
          parts: { ...built.parts, body: item.value },
        });
      }
    }
  }

  for (const param of op.params) {
    if (param.in === "path") continue;
    const base =
      param.in === "query" ? built.parts.query[param.name] : built.parts.headers[param.name];

    if (param.required) {
      found.push({
        name: `missing-${param.in}-${param.name}`,
        reason: `required ${param.in} parameter ${param.name} is missing`,
        parts: withoutParam(built.parts, param),
      });
    }

    if (base === undefined) continue;
    for (const item of mutations(param.schema, base, { recurse: false, limit: 3 })) {
      if (item.name.startsWith("null")) continue;
      found.push({
        name: `${item.name.replace(/-value$/, "")}-${param.in}-${param.name}`,
        reason: `${param.in} parameter ${param.name}: ${item.reason}`,
        parts: withParam(built.parts, param, item.value),
      });
    }
  }

  if (found.length === 0) {
    if (op.body !== undefined || op.params.some((param) => param.in !== "path")) {
      miss("invalid", "the schema gives nothing to break (no required fields or constraints)");
    }
    return;
  }

  for (const item of found.slice(0, options.maxInvalid)) {
    cases.push(
      makeCase(op, options, {
        check: "invalid",
        suffix: `invalid/${slug(item.name)}`,
        title: `${label(op)}: rejects invalid input (${item.reason})`,
        steps: [{ request: requestOf(op, item.parts) }],
        expect: [{ status: rejectionStatus(op) }],
        tags: [],
        notes: mutates(op)
          ? "If the API wrongly accepts this request it may create or change data."
          : undefined,
      }),
    );
  }
}

function deriveAuth(
  _spec: ApiSpec,
  op: ApiOperation,
  options: DeriveOptions,
  cases: QaCase[],
  miss: (check: string, reason: string) => void,
): void {
  if (!op.secured) return;

  // A rejected request needs a well-formed one to reject, not a real resource.
  const built = buildParts(op, { seededOnly: false });
  if (!built.ok) {
    miss("auth", built.reason);
    return;
  }

  cases.push(
    makeCase(op, options, {
      check: "auth",
      suffix: "auth/none",
      title: `${label(op)}: refuses a request with no credentials`,
      steps: [{ request: { ...requestOf(op, built.parts), auth: "none" } }],
      expect: [{ status: [401, 403] }],
      tags: [],
    }),
  );

  const forged = forgedCredential(op);
  if (forged === undefined) {
    miss("auth", "no header-based security scheme to forge a wrong credential for");
    return;
  }

  cases.push(
    makeCase(op, options, {
      check: "auth",
      suffix: "auth/invalid",
      title: `${label(op)}: refuses an invalid credential`,
      steps: [
        {
          request: {
            ...requestOf(op, {
              ...built.parts,
              headers: { ...built.parts.headers, ...forged },
            }),
            auth: "none",
          },
        },
      ],
      expect: [{ status: [401, 403] }],
      tags: [],
    }),
  );
}

const CREDENTIAL_FIELD = /pass(word|wd)|secret|api[_-]?key/i;

function credentialField(op: ApiOperation): string | undefined {
  const properties = op.body?.schema.properties;
  if (properties === null || typeof properties !== "object") return undefined;
  return Object.keys(properties).find((name) => CREDENTIAL_FIELD.test(name));
}

/** Slow models: a stream or a completion may take far longer than a CRUD call. */
const MODEL_TIMEOUT_MS = 60_000;

function deriveStream(
  op: ApiOperation,
  options: DeriveOptions,
  cases: QaCase[],
  miss: (check: string, reason: string) => void,
): void {
  const mode = op.streaming ?? (op.hints.stream !== undefined ? "sse" : undefined);
  if (mode === undefined) return;

  const built = buildParts(op, { seededOnly: true });
  if (!built.ok) {
    miss("stream", built.reason);
    return;
  }

  const parsed = StreamCheckSchema.safeParse({
    min_events: 1,
    no_error_event: true,
    ...(op.hints.stream ?? {}),
  });
  if (!parsed.success) {
    miss(
      "stream",
      `x-portolan-qa.stream is not valid: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`,
    );
    return;
  }

  const success = op.responses.filter((response) => /^2/.test(response.status));
  const sampled = op.hints.samples !== undefined;
  const checks: HttpCheck[] = [{ status: statusOf(success) }, { stream: parsed.data }];

  cases.push(
    makeCase(op, options, {
      check: "stream",
      suffix: "stream",
      title: `${label(op)}: the event stream is well-formed and ends cleanly`,
      steps: [
        {
          request: requestOf(op, built.parts, { stream: mode }),
          timeout_ms: MODEL_TIMEOUT_MS,
          expect: checks,
          ...samplingOf(op),
        },
      ],
      // A sampled step keeps its checks on the step, so they run on every sample.
      expect: [],
      tags: sampled ? ["sampled"] : [],
      notes: undeclaredPost(op),
    }),
  );
}

function deriveStructured(
  op: ApiOperation,
  options: DeriveOptions,
  cases: QaCase[],
  miss: (check: string, reason: string) => void,
): void {
  const structured = op.hints.structured;
  if (structured === undefined) return;
  if (op.streaming !== undefined) {
    miss(
      "structured",
      "this operation streams: put the schema in x-portolan-qa.stream.assemble.json_schema",
    );
    return;
  }

  const built = buildParts(op, { seededOnly: true });
  if (!built.ok) {
    miss("structured", built.reason);
    return;
  }

  const success = op.responses.filter((response) => /^2/.test(response.status));

  cases.push(
    makeCase(op, options, {
      check: "structured",
      suffix: "structured",
      title: `${label(op)}: the structured output at ${structured.path} conforms to its schema`,
      steps: [
        {
          request: requestOf(op, built.parts),
          timeout_ms: MODEL_TIMEOUT_MS,
          expect: [
            { status: statusOf(success) },
            { json: { path: structured.path, schema: structured.schema } },
          ],
          ...samplingOf(op),
        },
      ],
      expect: [],
      tags: op.hints.samples !== undefined ? ["sampled"] : [],
      notes: undeclaredPost(op),
    }),
  );
}

function samplingOf(op: ApiOperation): { samples?: number; min_pass_rate?: number } {
  return {
    ...(op.hints.samples !== undefined ? { samples: op.hints.samples } : {}),
    ...(op.hints.min_pass_rate !== undefined ? { min_pass_rate: op.hints.min_pass_rate } : {}),
  };
}

/** A POST is a write unless the spec says it is not; say so where it matters. */
function undeclaredPost(op: ApiOperation): string | undefined {
  return op.method === "POST" && op.hints.safe !== true
    ? "This POST counts as a write, so it needs an environment with writes on. If it only reads (a completion, a search), set x-portolan-qa.safe: true in the spec."
    : undefined;
}

function forgedCredential(op: ApiOperation): Record<string, string> | undefined {
  for (const scheme of op.security) {
    if (scheme.kind === "bearer") return { authorization: `Bearer qa-invalid-${UNIQ}` };
    if (scheme.kind === "basic") {
      return { authorization: `Basic ${Buffer.from("qa:invalid").toString("base64")}` };
    }
    if (scheme.kind === "header") return { [scheme.name.toLowerCase()]: `qa-invalid-${UNIQ}` };
  }
  return undefined;
}

function happyChecks(op: ApiOperation, options: DeriveOptions): HttpCheck[] {
  const success = op.responses.filter((response) => /^2/.test(response.status));
  const checks: HttpCheck[] = [{ status: statusOf(success) }];

  // With several documented successes there is no telling which one a request
  // gets, so the body and type checks wait for one that is unambiguous.
  const only = success.length === 1 ? success[0] : undefined;
  if (only !== undefined) {
    if (only.contentTypes.length > 0) {
      const alternatives = only.contentTypes.map((type) =>
        escapeRegex(type.split(";")[0] as string),
      );
      checks.push({
        header: { name: "content-type", matches: `^(${alternatives.join("|")})` },
      });
    }
    if (only.schema !== undefined && op.method !== "HEAD") checks.push({ schema: only.schema });
  }

  if (options.latencyMs > 0) checks.push({ latency_ms: options.latencyMs });
  return checks;
}

/**
 * What counts as "the API rejected this input": 400 and 422, plus any other 4xx the spec
 * documents for the operation. Not 401, 403, 404, 405 or 429: those say the request never
 * reached validation (no or wrong credential, no such route or resource), so accepting
 * them would let a case pass without testing anything.
 */
export function rejectionStatus(op: ApiOperation): number[] {
  const documented = op.responses
    .filter((response) => /^4\d\d$/.test(response.status))
    .map((response) => Number(response.status))
    .filter((code) => ![401, 403, 404, 405, 429].includes(code));
  return [...new Set([400, 422, ...documented])].sort((a, b) => a - b);
}

export function statusOf(success: ApiResponse[]): number | number[] | string {
  const codes = success
    .filter((response) => /^\d{3}$/.test(response.status))
    .map((r) => Number(r.status));
  if (success.some((response) => /^2xx$/i.test(response.status))) return "2xx";
  if (codes.length === 0) return "2xx";
  return codes.length === 1 ? (codes[0] as number) : codes;
}

/**
 * Values for one request: what the spec requires, filled in.
 *
 * With `seededOnly`, a path parameter must have a value the spec or a hint gives,
 * because inventing an id would test a 404, not the operation.
 */
export function buildParts(op: ApiOperation, options: { seededOnly: boolean }): Built {
  const mutating = mutates(op);
  const hints = op.hints.request ?? {};
  let path = op.path;

  for (const param of op.params.filter((item) => item.in === "path")) {
    const hinted = hints.path?.[param.name];
    if (hinted === undefined && options.seededOnly && !hasSeed(param.schema)) {
      return {
        ok: false,
        reason: `path parameter {${param.name}} needs an existing resource: the lifecycle checks cover it, or give one in x-portolan-qa.request.path`,
      };
    }

    const value =
      hinted !== undefined
        ? { ok: true as const, value: hinted }
        : generateValid(param.schema, { preferExamples: true });
    if (!value.ok) return { ok: false, reason: `path parameter {${param.name}}: ${value.reason}` };

    const text = String(value.value);
    path = path.replace(`{${param.name}}`, text.includes("${") ? text : encodeURIComponent(text));
  }

  const query: Record<string, unknown> = { ...(hints.query ?? {}) };
  const headers: Record<string, string> = { ...(hints.headers ?? {}) };

  for (const param of op.params) {
    if (param.in === "path" || !param.required) continue;
    const target = param.in === "query" ? query : headers;
    if (Object.hasOwn(target, param.name)) continue;

    const value = generateValid(param.schema, { preferExamples: true });
    if (!value.ok)
      return { ok: false, reason: `${param.in} parameter ${param.name}: ${value.reason}` };
    target[param.name] = param.in === "header" ? String(value.value) : value.value;
  }

  const parts: Parts = { path, query, headers };

  if (op.body !== undefined) {
    if (hints.body !== undefined) {
      if (op.body.form) parts.form = stringify(hints.body);
      else parts.body = hints.body;
    } else {
      const value = generateValid(op.body.schema, { preferExamples: !mutating });
      if (!value.ok) {
        if (op.body.required) return { ok: false, reason: `request body: ${value.reason}` };
      } else if (op.body.form) {
        parts.form = stringify(value.value);
      } else {
        parts.body = value.value;
      }
    }
  }

  return { ok: true, parts };
}

function hasSeed(schema: JsonSchema): boolean {
  return (
    schema.example !== undefined ||
    (Array.isArray(schema.examples) && schema.examples.length > 0) ||
    schema.default !== undefined ||
    schema.const !== undefined ||
    (Array.isArray(schema.enum) && schema.enum.length > 0)
  );
}

function stringify(value: unknown): Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      typeof item === "string" ? item : JSON.stringify(item),
    ]),
  );
}

function withoutParam(parts: Parts, param: ApiParam): Parts {
  if (param.in === "query") {
    const { [param.name]: _removed, ...query } = parts.query;
    return { ...parts, query };
  }
  const { [param.name]: _removed, ...headers } = parts.headers;
  return { ...parts, headers };
}

function withParam(parts: Parts, param: ApiParam, value: unknown): Parts {
  return param.in === "query"
    ? { ...parts, query: { ...parts.query, [param.name]: value } }
    : { ...parts, headers: { ...parts.headers, [param.name]: String(value) } };
}

export function mutates(op: ApiOperation): boolean {
  return requestMutates({ method: op.method, safe: op.hints.safe === true });
}

export function requestOf(
  op: ApiOperation,
  parts: Parts,
  extra: { stream?: "sse" | "ndjson" } = {},
): HttpStep["request"] {
  const method = op.method;
  const query = Object.fromEntries(
    Object.entries(parts.query).map(([key, value]) => [key, scalarOrList(value)]),
  );

  return {
    method,
    path: parts.path,
    ...(Object.keys(query).length > 0 ? { query } : {}),
    ...(Object.keys(parts.headers).length > 0 ? { headers: parts.headers } : {}),
    ...(parts.body !== undefined ? { body: parts.body } : {}),
    ...(parts.form !== undefined ? { form: parts.form } : {}),
    ...(op.hints.safe === true && method === "POST" ? { safe: true } : {}),
    ...(extra.stream !== undefined ? { stream: extra.stream } : {}),
  };
}

function scalarOrList(value: unknown): string | number | boolean | (string | number | boolean)[] {
  const scalar = (item: unknown): string | number | boolean =>
    typeof item === "string" || typeof item === "number" || typeof item === "boolean"
      ? item
      : JSON.stringify(item);
  return Array.isArray(value) ? value.map(scalar) : scalar(value);
}

export type CaseInput = {
  check: CheckClass;
  suffix: string;
  title: string;
  steps: HttpStep[];
  expect: HttpCheck[];
  tags?: string[];
  notes?: string | undefined;
};

export function makeCase(op: ApiOperation, options: DeriveOptions, input: CaseInput): QaCase {
  const mutating = mutates(op);

  return {
    schema: 1,
    id: `api/${slug(op.id)}/${input.suffix}`,
    title: input.title.slice(0, 200),
    suite: "api",
    effect: mutating ? "write" : "read",
    status: "draft",
    tags: ["api", `api:${input.check}`, `op:${op.id}`, ...(input.tags ?? [])],
    touches: [],
    routes: [`${op.method} ${op.path}`],
    mode: "http",
    openapi: { file: options.file, operation_id: op.id },
    setup: [],
    steps: input.steps,
    expect: input.expect,
    fixtures: [],
    source: { kind: "generated" },
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
  };
}

export function label(op: ApiOperation): string {
  return `${op.method} ${op.path}`;
}

export function slug(text: string): string {
  const value = text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-]+$/g, "");
  return value === "" ? "op" : value;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

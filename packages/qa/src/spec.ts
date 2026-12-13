import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

import { z } from "zod";

export const LocatorSchema = z.object({
  role: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  name_re: z.string().min(1).optional(),
  /** Part of the accessible name, ignoring case: a list row's link is named by the whole row. */
  name_contains: z.string().min(1).optional(),
  ctx: z.string().min(1).optional(),
  ordinal: z.number().int().min(0).optional(),
  test_id: z.string().min(1).optional(),
  attr: z.enum(["name", "value", "text", "href"]).optional(),
  attribute: z.string().min(1).optional(),
  pattern: z.string().min(1).optional(),
});

const DoStepSchema = z.discriminatedUnion("do", [
  z.object({
    do: z.enum(["click", "check", "uncheck"]),
    target: LocatorSchema,
  }),
  z.object({
    do: z.enum(["fill", "select"]),
    target: LocatorSchema,
    value: z.string(),
  }),
  z.object({
    do: z.literal("press"),
    key: z.string().min(1),
    target: LocatorSchema.optional(),
  }),
  /** Save a PNG of the page as `<name>.png` in the run's evidence folder. */
  z.object({
    do: z.literal("screenshot"),
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/, "a file-safe name"),
  }),
]);

/**
 * How page text is compared. `text` ignores case and treats any run of
 * whitespace (line breaks between blocks included) as one space, so CSS
 * upper-casing or a label split across elements does not break a check.
 */
export const TextNormalizeSchema = z.enum(["text"]);

export const ViewportSchema = z.object({
  width: z.number().int().min(200).max(4000),
  height: z.number().int().min(200).max(4000),
  device_scale_factor: z.number().min(1).max(4).optional(),
  is_mobile: z.boolean().optional(),
});
export type QaViewport = z.infer<typeof ViewportSchema>;

/** A regex a check can compile: a bad one is a case error, not a crash mid-run. */
const Pattern = z
  .string()
  .min(1)
  .refine(
    (value) => {
      try {
        new RegExp(value);
        return true;
      } catch {
        return false;
      }
    },
    { message: "matches is not a valid regular expression" },
  );

const Scalar = z.union([z.string(), z.number(), z.boolean()]);

export const HTTP_METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** Methods that must not change server state. */
export const SAFE_METHODS: readonly HttpMethod[] = ["GET", "HEAD", "OPTIONS"];

export function isMutating(method: HttpMethod): boolean {
  return !SAFE_METHODS.includes(method);
}

/** True when the request may change server state: a write method not declared safe. */
export function requestMutates(request: {
  method: HttpMethod;
  safe?: boolean | undefined;
}): boolean {
  return isMutating(request.method) && request.safe !== true;
}

/**
 * One HTTP request. `path` is relative to the environment's base URL, or an
 * absolute URL on that same origin. Values may hold `${fixture.*}`, `${env.QA_*}`,
 * `${save.*}` and `${uniq}` placeholders; a value that is exactly one `${save.*}`
 * keeps the saved value's JSON type.
 */
export const RequestSchema = z
  .object({
    method: z.enum(HTTP_METHODS),
    path: z.string().min(1),
    query: z.record(z.string(), z.union([Scalar, z.array(Scalar)])).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    /** A JSON body. Sent as application/json unless a content-type header says otherwise. */
    body: z.unknown().optional(),
    /** A form body, sent as application/x-www-form-urlencoded. Not with `body`. */
    form: z.record(z.string(), z.string()).optional(),
    /** A profile name to send that profile's credentials, or `none` to send none. */
    auth: z.string().min(1).optional(),
    /** Read the response as an event stream, keeping each event and when it arrived. */
    stream: z.enum(["sse", "ndjson", "chunked"]).optional(),
    /**
     * A POST that does not change server state, such as an LLM completion or a
     * search. The author says so; the case must then be `effect: read`.
     */
    safe: z.boolean().optional(),
  })
  .refine((value) => !(value.body !== undefined && value.form !== undefined), {
    message: "a request has a body or a form, not both",
  })
  .refine((value) => value.safe !== true || value.method === "POST", {
    message: "only a POST can be declared safe; GET, HEAD and OPTIONS already are",
  });

const JSON_TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"] as const;

const ElementMatchSchema = z.object({
  /** Where in each element to look; `$` is the element itself. */
  path: z.string().min(1),
  equals: z.unknown(),
});

const JsonCheckSchema = z
  .object({
    /** `$` is the whole body; otherwise a dot path such as `items.0.id`. */
    path: z.string().min(1),
    equals: z.unknown().optional(),
    exists: z.boolean().optional(),
    matches: Pattern.optional(),
    type: z.enum(JSON_TYPES).optional(),
    /** The value conforms to this JSON Schema. A string value is parsed as JSON first. */
    schema: z.record(z.string(), z.unknown()).optional(),
    /** The value is an array and some element has `path` equal to `equals`. */
    any: ElementMatchSchema.optional(),
    /** The value is an array and no element has `path` equal to `equals`. */
    none: ElementMatchSchema.optional(),
  })
  .refine(
    (value) =>
      Object.hasOwn(value, "equals") ||
      value.exists !== undefined ||
      value.matches !== undefined ||
      value.type !== undefined ||
      value.schema !== undefined ||
      value.any !== undefined ||
      value.none !== undefined,
    { message: "a json check needs equals, exists, matches, type, schema, any or none" },
  );

/** Checks on a streamed response: its events, their order, timing, and the text they add up to. */
export const StreamCheckSchema = z
  .object({
    min_events: z.number().int().min(0).optional(),
    max_events: z.number().int().min(1).optional(),
    /**
     * The event names in order, as a pattern: `["start", "delta*", "done"]`.
     * `*` is zero or more, `+` one or more, `?` zero or one.
     */
    event_order: z.array(z.string().min(1)).min(1).optional(),
    /** A JSON path in each event's data that names it, when the stream has no `event:` field. */
    name_path: z.string().min(1).optional(),
    /** The last event is named this, or its data is exactly this (`[DONE]`). */
    terminal: z.string().min(1).optional(),
    /** No event is named `error` and none carries a top-level `error` key. */
    no_error_event: z.boolean().optional(),
    /** The first event arrives within this many milliseconds. */
    ttfb_ms: z.number().int().min(1).optional(),
    /** The whole stream ends within this many milliseconds. */
    total_ms: z.number().int().min(1).optional(),
    /** No gap between events is longer than this: a stalled stream fails. */
    gap_ms: z.number().int().min(1).optional(),
    /** Join the string at `path` from every event, then check the result. */
    assemble: z
      .object({
        path: z.string().min(1),
        contains: z.string().optional(),
        equals: z.string().optional(),
        matches: Pattern.optional(),
        min_length: z.number().int().min(0).optional(),
        /** Parse the assembled text as JSON and validate it against this schema. */
        json_schema: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "a stream check needs at least one property",
  });

const HeaderCheckSchema = z
  .object({
    name: z.string().min(1),
    equals: z.string().optional(),
    exists: z.boolean().optional(),
    matches: Pattern.optional(),
  })
  .refine(
    (value) =>
      value.equals !== undefined || value.exists !== undefined || value.matches !== undefined,
    { message: "a header check needs equals, exists or matches" },
  );

/** Checks on an HTTP response. */
export const HttpCheckSchema = z.union([
  /** An exact status, a list of statuses, or a class such as `2xx`. */
  z.object({
    status: z.union([
      z.number().int().min(100).max(599),
      z.array(z.number().int().min(100).max(599)).min(1),
      z.string().regex(/^[1-5]xx$/),
    ]),
  }),
  z.object({ json: JsonCheckSchema }),
  z.object({ header: HeaderCheckSchema }),
  /** The JSON body conforms to this JSON Schema. */
  z.object({ schema: z.record(z.string(), z.unknown()) }),
  /** The response arrived within this many milliseconds. */
  z.object({ latency_ms: z.number().int().min(1) }),
  z.object({ stream: StreamCheckSchema }),
]);

export const HttpStepSchema = z.object({
  request: RequestSchema,
  /** Name -> JSON path in the response body, or `header:<name>` for a header. */
  save: z
    .record(
      z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/, "a saved name is an identifier"),
      z.string(),
    )
    .optional(),
  /** Checks run on this step's response, before the next step. */
  expect: z.array(HttpCheckSchema).optional(),
  /** Sent as the `Idempotency-Key` header. */
  idempotency_key: z.string().min(1).optional(),
  /** Required for a mutating request in an `irreversible` case. */
  confirm: z.boolean().optional(),
  /** Overrides the run's request timeout for this step, such as a slow model. */
  timeout_ms: z.number().int().min(1).max(600_000).optional(),
  /**
   * Send the request this many times and judge the pass rate, for an endpoint
   * whose output varies. The checks in `expect` run on each response.
   */
  samples: z.number().int().min(2).max(50).optional(),
  /** With `samples`: the share that must pass, 0 to 1. Default 1 (all). */
  min_pass_rate: z.number().min(0).max(1).optional(),
});

export const StepSchema = z.union([
  HttpStepSchema,
  z.object({
    op: z.string().min(1),
    params: z.record(z.string(), z.unknown()).optional(),
    confirm: z.boolean().optional(),
    /** Overrides the key the runner derives for this write. */
    idempotency_key: z.string().min(1).optional(),
  }),
  z.object({ goto: z.string().min(1) }),
  DoStepSchema,
  z.object({
    await: z.enum(["url", "text", "visible", "absent", "value"]),
    pattern: z.string().min(1).optional(),
    contains: z.string().min(1).optional(),
    /** For text: compare ignoring case and whitespace runs. */
    normalize: TextNormalizeSchema.optional(),
    /** For visible, absent and value: the control to wait for. */
    target: LocatorSchema.optional(),
    /** For value: what the control's value must equal. */
    equals: z.string().optional(),
    timeout_ms: z.number().int().min(1).optional(),
  }),
]);

/** A URL check: a path regex, or `{ pathname?, query?, hash? }` to say which parts matter. */
export const UrlCheckSchema = z.union([
  z.string().min(1),
  z
    .object({
      pathname: z.string().min(1).optional(),
      query: z.record(z.string(), z.string()).optional(),
      hash: z.string().min(1).optional(),
    })
    .refine((value) => Object.keys(value).length > 0, "a url check needs pathname, query or hash"),
]);

export const CheckSchema = z.union([
  z.object({ url: UrlCheckSchema }),
  z.object({
    text: z.object({ contains: z.string().min(1), normalize: TextNormalizeSchema.optional() }),
  }),
  z.object({ visible: LocatorSchema }),
  z.object({ absent: LocatorSchema }),
  z.object({ value: z.object({ target: LocatorSchema, equals: z.string() }) }),
  z.object({
    map_post: z.object({
      op: z.string().min(1),
      params: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
  HttpCheckSchema,
]);

export const CaseStatusSchema = z.enum(["draft", "verified", "broken", "disabled"]);

export const QaCaseSchema = z
  .object({
    schema: z.literal(1),
    id: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/, "case id must be path-like"),
    title: z.string().min(1).max(200),
    suite: z.string().min(1).max(100),
    effect: z.enum(["read", "write", "irreversible"]),
    status: CaseStatusSchema.default("draft"),
    tags: z.array(z.string().min(1)).default([]),
    touches: z.array(z.string().min(1)).default([]),
    routes: z.array(z.string().min(1)).default([]),
    map: z
      .union([
        z.object({
          site: z.string().min(1),
          version: z.number().int().min(1),
          op: z.string().min(1),
        }),
        // The write has no op to point at yet. Say why, so the placeholder is
        // reported instead of passing for a real link.
        z.object({ site: z.string().min(1), pending: z.string().min(1).max(300) }),
      ])
      .optional(),
    // Absent means a browser case. Left optional with no default so adding it
    // does not change the content hash of an existing case.
    mode: z.enum(["ui", "http"]).optional(),
    // The OpenAPI operation an http case exercises. Used to track drift.
    openapi: z.object({ file: z.string().min(1), operation_id: z.string().min(1) }).optional(),
    // A browser case may start with request steps (reset state through the
    // app's API); each runs on its own, so values they save do not carry over.
    setup: z.array(StepSchema).default([]),
    // The browser window for this case; overrides qa.viewport.
    viewport: ViewportSchema.optional(),
    steps: z.array(StepSchema).min(1),
    // Runs after the steps, pass or fail, to remove what the case created.
    teardown: z.array(StepSchema).optional(),
    expect: z.array(CheckSchema).default([]),
    fixtures: z.array(z.string().min(1)).default([]),
    source: z
      .object({
        kind: z.enum(["manual", "trace", "generated"]),
        trace_id: z.string().min(1).optional(),
        commit: z.string().min(1).optional(),
      })
      .optional(),
    notes: z.string().optional(),
    // The author says this case is meant to fail until the app is fixed.
    expect_failure: z
      .object({
        reason: z.string().min(1).max(300),
        issue: z.string().min(1).max(200).optional(),
      })
      .optional(),
    // Written by verify: the failure the case showed on every replay.
    known_failure: z
      .object({ code: z.string().min(1), step: z.number().int().min(0).optional() })
      .optional(),
    verifiedAt: z.string().min(1).optional(),
    verifyRuns: z.number().int().min(1).optional(),
    verifiedSha: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    const http = value.mode === "http";

    if (!http && value.effect !== "read" && value.map === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "a write case needs a map so its effects are governed",
        path: ["map"],
      });
    }

    const phases = [
      ["setup", value.setup],
      ["steps", value.steps],
      ["teardown", value.teardown ?? []],
    ] as const;

    for (const [phase, steps] of phases) {
      for (const [index, step] of steps.entries()) {
        const isHttp = isHttpStep(step);
        if (http && !isHttp) {
          ctx.addIssue({
            code: "custom",
            message: 'an http case has only request steps; remove this step or drop mode "http"',
            path: [phase, index],
          });
        }
        if (!http && isHttp && phase !== "setup") {
          ctx.addIssue({
            code: "custom",
            message: 'a request step needs mode "http" (a browser case may use one in setup)',
            path: [phase, index],
          });
        }
        if (isHttp && value.effect === "read" && requestMutates(step.request)) {
          ctx.addIssue({
            code: "custom",
            message: `${step.request.method} changes server state, but the case says effect: read (a POST that only reads, such as a completion or a search, can set safe: true)`,
            path: [phase, index, "request", "method"],
          });
        }
        if (isHttp && step.samples !== undefined) {
          if (requestMutates(step.request)) {
            ctx.addIssue({
              code: "custom",
              message:
                "sampling repeats the request, so it is only for one that does not change state (a GET, or a POST declared safe)",
              path: [phase, index, "samples"],
            });
          }
          if (step.save !== undefined) {
            ctx.addIssue({
              code: "custom",
              message: "a sampled step cannot save values: which sample would they come from?",
              path: [phase, index, "save"],
            });
          }
          if (phase === "steps" && index === value.steps.length - 1 && value.expect.length > 0) {
            ctx.addIssue({
              code: "custom",
              message:
                "put the checks on a sampled step in its own expect, so they run on every sample",
              path: ["expect"],
            });
          }
        }
        if (isHttp && step.min_pass_rate !== undefined && step.samples === undefined) {
          ctx.addIssue({
            code: "custom",
            message: "min_pass_rate needs samples",
            path: [phase, index, "min_pass_rate"],
          });
        }
      }
    }

    if (!http && value.teardown !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'teardown is only for http cases (mode "http")',
        path: ["teardown"],
      });
    }

    for (const [index, check] of value.expect.entries()) {
      if (http !== isHttpCheck(check)) {
        ctx.addIssue({
          code: "custom",
          message: http
            ? "an http case checks the response: status, json, header, schema or latency_ms"
            : 'this check reads an HTTP response and needs mode "http"',
          path: ["expect", index],
        });
      }
    }
  });

export type StreamCheck = z.infer<typeof StreamCheckSchema>;
export type HttpStep = z.infer<typeof HttpStepSchema>;
export type HttpCheck = z.infer<typeof HttpCheckSchema>;
export type HttpRequest = z.infer<typeof RequestSchema>;

export function isHttpStep(step: unknown): step is HttpStep {
  return step !== null && typeof step === "object" && "request" in step;
}

export function isHttpCheck(check: unknown): check is HttpCheck {
  return (
    check !== null &&
    typeof check === "object" &&
    ("status" in check ||
      "json" in check ||
      "header" in check ||
      "schema" in check ||
      "latency_ms" in check ||
      "stream" in check)
  );
}

export type GovernedMap = { site: string; version: number; op: string };

/** The op a case is checked against, when it names one. */
export function governedMap(spec: { map?: { site: string } }): GovernedMap | undefined {
  const map = spec.map as Partial<GovernedMap> | undefined;
  return map?.op !== undefined && map.version !== undefined
    ? { site: map.site as string, version: map.version, op: map.op }
    : undefined;
}

/** Why a write case has no op yet, when it says so. */
export function pendingMap(spec: { map?: { site: string } }): string | undefined {
  return (spec.map as { pending?: string } | undefined)?.pending;
}

export const SuiteSchema = z.object({
  schema: z.literal(1),
  name: z.string().min(1).max(100),
  title: z.string().min(1).max(200),
  include: z.object({
    tags: z.array(z.string().min(1)).optional(),
    ids: z.array(z.string().min(1)).optional(),
    globs: z.array(z.string().min(1)).optional(),
  }),
  exclude: z
    .object({
      tags: z.array(z.string().min(1)).optional(),
      ids: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  continue_on_failure: z.boolean().default(true),
  repeat: z.number().int().min(1).optional(),
  /**
   * Requests run before and after every case the suite runs, to reset shared
   * server state. `after_each` runs whether or not the case passed.
   */
  before_each: z.array(HttpStepSchema).optional(),
  after_each: z.array(HttpStepSchema).optional(),
});

export type QaLocator = z.infer<typeof LocatorSchema>;
export type QaStep = z.infer<typeof StepSchema>;
export type QaCheck = z.infer<typeof CheckSchema>;
export type QaCase = z.infer<typeof QaCaseSchema>;
export type QaSuite = z.infer<typeof SuiteSchema>;
export type CaseStatus = z.infer<typeof CaseStatusSchema>;

export type LoadedCase = {
  spec: QaCase;
  path: string;
  /** Path relative to the cases directory, posix separators. */
  relativePath: string;
  /** sha256 of the file bytes. */
  sha: string;
  text: string;
};

export type LoadedSuite = {
  spec: QaSuite;
  path: string;
  sha: string;
  text: string;
};

export function caseIdFromRelativePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\.json$/i, "");
}

/** The status a case really has. A stale verified claim is a draft. */
export function effectiveStatus(spec: QaCase): CaseStatus | "quarantined" | "orphaned" {
  if (spec.status !== "verified") return spec.status;
  if (spec.verifiedSha === undefined) return "draft";
  return spec.verifiedSha === caseContentSha(spec) ? "verified" : "draft";
}

/**
 * A stable hash of the case's content, excluding the trust fields.
 *
 * `sha256(stableJson(case without status, verifiedAt, verifyRuns, verifiedSha))`
 * so a JSON key reorder does not invalidate verification and an edit does.
 */
export function caseContentSha(spec: QaCase): string {
  const copy: Record<string, unknown> = { ...spec };
  delete copy.status;
  delete copy.verifiedAt;
  delete copy.verifyRuns;
  delete copy.verifiedSha;
  delete copy.known_failure;
  return createHash("sha256")
    .update(JSON.stringify(stable(copy)))
    .digest("hex");
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function parseCase(input: unknown, filePath?: string): QaCase {
  const spec = QaCaseSchema.parse(input);

  if (filePath !== undefined) {
    const normalized = filePath.replace(/\\/g, "/");
    if (!normalized.endsWith(`${spec.id}.json`)) {
      throw new Error(`case id "${spec.id}" does not match its path "${filePath}"`);
    }
  }

  return spec;
}

export function parseSuite(input: unknown, filePath?: string): QaSuite {
  const spec = SuiteSchema.parse(input);

  if (filePath !== undefined) {
    const normalized = filePath.replace(/\\/g, "/");
    if (!normalized.endsWith(`${spec.name}.json`)) {
      throw new Error(`suite name "${spec.name}" does not match its path "${filePath}"`);
    }
  }

  return spec;
}

export function readCaseFile(path: string): LoadedCase {
  const text = readFileSync(path, "utf8");
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
  }

  const spec = parseCase(parsed, path);
  return { spec, path, relativePath: relativePathOf(path), sha: sha256(text), text };
}

export function readSuiteFile(path: string): LoadedSuite {
  const text = readFileSync(path, "utf8");
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
  }

  const spec = parseSuite(parsed, path);
  return { spec, path, sha: sha256(text), text };
}

export type WriteCaseOptions = {
  status?: CaseStatus;
  verifiedRuns?: number;
  /** The failure a case with `expect_failure` showed on every replay. */
  knownFailure?: { code: string; step?: number };
  now?: Date;
};

/**
 * Write a case atomically. `qa_case_write` always forces `draft`; only
 * `qa_verify` may write `verified`, and it stamps the content hash.
 */
export function writeCaseFile(path: string, input: QaCase, options: WriteCaseOptions = {}): QaCase {
  const status = options.status ?? "draft";
  const spec: QaCase = { ...input, status };

  if (status === "verified") {
    spec.verifiedAt = (options.now ?? new Date()).toISOString();
    spec.verifyRuns = options.verifiedRuns ?? spec.verifyRuns ?? 3;
    spec.verifiedSha = caseContentSha({ ...spec, verifiedSha: undefined });
    if (options.knownFailure !== undefined) spec.known_failure = options.knownFailure;
    else delete spec.known_failure;
  } else {
    delete spec.known_failure;
    delete spec.verifiedAt;
    delete spec.verifyRuns;
    delete spec.verifiedSha;
  }

  const body = `${JSON.stringify(QaCaseSchema.parse(spec), null, 2)}\n`;
  const tmp = `${path}.${process.pid}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(tmp, body, "utf8");
  renameSync(tmp, path);
  return spec;
}

export function loadCases(dir: string): LoadedCase[] {
  if (!existsSync(dir)) return [];

  const cases = listJsonFiles(dir)
    .map((path) => readCaseFile(path))
    .sort((a, b) => a.spec.id.localeCompare(b.spec.id));

  const seen = new Map<string, string>();
  for (const item of cases) {
    const prior = seen.get(item.spec.id);
    if (prior !== undefined) {
      throw new Error(`duplicate case id "${item.spec.id}" in ${prior} and ${item.path}`);
    }
    seen.set(item.spec.id, item.path);
  }

  return cases;
}

export function loadSuites(dir: string): LoadedSuite[] {
  if (!existsSync(dir)) return [];
  return listJsonFiles(dir)
    .map((path) => readSuiteFile(path))
    .sort((a, b) => a.spec.name.localeCompare(b.spec.name));
}

export function caseMatchesSuite(c: QaCase, suite: QaSuite): boolean {
  const include = suite.include;
  const exclude = suite.exclude;

  if (exclude?.ids?.includes(c.id) === true) return false;
  if (exclude?.tags?.some((tag) => c.tags.includes(tag)) === true) return false;

  const byId = include.ids?.includes(c.id) === true;
  const byTag =
    include.tags === undefined || include.tags.length === 0
      ? false
      : include.tags.some((tag) => c.tags.includes(tag));
  const byGlob =
    include.globs === undefined || include.globs.length === 0
      ? false
      : include.globs.some((glob) => globMatches(glob, c.id));

  if (include.ids === undefined && include.tags === undefined && include.globs === undefined) {
    return true;
  }

  return byId || byTag || byGlob;
}

function relativePathOf(path: string): string {
  return relative(process.cwd(), resolve(path)).split(sep).join("/");
}

function listJsonFiles(dir: string): string[] {
  const found: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith(".json")) continue;
    if (entry.name.startsWith(".")) continue;
    found.push(resolve(entry.parentPath, entry.name));
  }

  return found;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stable(item));
  if (value === null || typeof value !== "object") return value;

  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) result[key] = stable(source[key]);
  return result;
}

/** A small glob matcher for `touches` and suite globs. */
export function globMatches(pattern: string, value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  const source = pattern.replace(/\\/g, "/");
  let regex = "";

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];

    if (char === "*" && next === "*") {
      if (source[index + 2] === "/") {
        regex += "(?:.*/)?";
        index += 2;
      } else {
        regex += ".*";
        index += 1;
      }
      continue;
    }

    if (char === "*") {
      regex += "[^/]*";
      continue;
    }

    if (char === "?") {
      regex += "[^/]";
      continue;
    }

    regex += char !== undefined && /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
  }

  return new RegExp(`^${regex}$`).test(normalized);
}

import { readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import { parse as parseYaml } from "yaml";

import { QaError } from "../errors.js";
import { HTTP_METHODS, type HttpMethod, sha256 } from "../spec.js";

export type JsonSchema = Record<string, unknown>;

export type ApiParam = {
  name: string;
  in: "path" | "query" | "header";
  required: boolean;
  schema: JsonSchema;
};

export type ApiResponse = {
  /** `200`, `2XX` or `default`, as the spec spells it. */
  status: string;
  /** The JSON body schema, when the response documents one. */
  schema?: JsonSchema;
  contentTypes: string[];
};

/** How a request proves who it is, as far as a test needs to forge a wrong one. */
export type ApiSecurity =
  | { kind: "bearer" }
  | { kind: "basic" }
  | { kind: "header"; name: string }
  | { kind: "other"; description: string };

/** Hints a team writes into the spec as `x-portolan-qa`, on an operation. */
export type OperationHints = {
  skip?: string;
  /** A POST that does not change state (a completion, a search): runs on a read-only environment. */
  safe?: boolean;
  /** Send the request this many times and judge the pass rate. For output that varies. */
  samples?: number;
  min_pass_rate?: number;
  /** Checks on a streamed response; see the stream check in a case. */
  stream?: Record<string, unknown>;
  /** The response holds JSON as text at `path`; it must conform to `schema`. */
  structured?: { path: string; schema: JsonSchema };
  /** Values for a request the spec cannot generate: ids that exist, a known account. */
  request?: {
    path?: Record<string, unknown>;
    query?: Record<string, unknown>;
    headers?: Record<string, string>;
    body?: unknown;
  };
};

export type ApiOperation = {
  id: string;
  method: HttpMethod;
  path: string;
  summary?: string;
  tags: string[];
  params: ApiParam[];
  body?: { required: boolean; contentType: string; schema: JsonSchema; form: boolean };
  responses: ApiResponse[];
  /** False when the operation opts out of the spec's security. */
  secured: boolean;
  security: ApiSecurity[];
  deprecated: boolean;
  /** Set when a documented success response is an event stream. */
  streaming?: "sse" | "ndjson";
  hints: OperationHints;
  /** A hash of this operation's definition, so a change shows up in a diff. */
  sha: string;
};

export type ApiSpec = {
  file: string;
  /** A hash of the spec file's bytes. */
  sha: string;
  openapi: string;
  title: string;
  servers: string[];
  operations: ApiOperation[];
  /** Operations a test cannot be built for, and why. Never silently dropped. */
  skipped: { id: string; method: string; path: string; reason: string }[];
  hints: { latency_ms?: number };
};

const MAX_DEPTH = 24;
/** Nodes one spec may expand to. A schema shared without a cycle can still blow up exponentially. */
const MAX_NODES = 2_000_000;
const REF_FILE = /\.(json|ya?ml)$/i;

/** Read an OpenAPI 3.0 or 3.1 file, JSON or YAML, and flatten it into operations. */
export function loadOpenApi(file: string): ApiSpec {
  const path = resolve(file);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new QaError(
      "spec_error",
      `cannot read the OpenAPI file ${file}: ${(error as Error).message}`,
    );
  }
  return parseOpenApi(text, path);
}

export function parseOpenApi(text: string, file: string): ApiSpec {
  const root = readDocument(text, file);
  const version = typeof root.openapi === "string" ? root.openapi : undefined;

  if (version === undefined) {
    throw new QaError(
      "spec_error",
      typeof root.swagger === "string"
        ? `${file} is Swagger ${root.swagger}; convert it to OpenAPI 3 first (for example with swagger2openapi)`
        : `${file} has no "openapi" field, so it is not an OpenAPI document`,
    );
  }
  if (!/^3\.[01]\./.test(`${version}.`)) {
    throw new QaError("spec_error", `OpenAPI ${version} is not supported; use 3.0 or 3.1`);
  }

  const resolver = new Resolver(root, file);
  const paths = asRecord(root.paths);
  const operations: ApiOperation[] = [];
  const skipped: ApiSpec["skipped"] = [];
  const seen = new Set<string>();

  for (const [path, rawItem] of Object.entries(paths)) {
    const item = asRecord(resolver.deref(rawItem));
    const shared = asArray(item.parameters);

    for (const method of HTTP_METHODS) {
      const rawOp = item[method.toLowerCase()];
      if (rawOp === undefined) continue;
      const op = asRecord(resolver.deref(rawOp));
      const hints = readHints(op["x-portolan-qa"]);

      let id = typeof op.operationId === "string" ? op.operationId : synthesizeId(method, path);
      if (seen.has(id)) id = `${id}_${method.toLowerCase()}`;
      seen.add(id);

      try {
        operations.push(buildOperation({ id, method, path, op, shared, root, resolver, hints }));
      } catch (error) {
        if (!(error instanceof Unsupported)) throw error;
        skipped.push({ id, method, path, reason: error.message });
      }
    }
  }

  const portolan = asRecord(root["x-portolan-qa"]);
  const info = asRecord(root.info);

  return {
    file,
    sha: sha256(text),
    openapi: version,
    title: typeof info.title === "string" ? info.title : file,
    servers: asArray(root.servers)
      .map((server) => asRecord(server).url)
      .filter((url): url is string => typeof url === "string"),
    operations,
    skipped,
    hints: typeof portolan.latency_ms === "number" ? { latency_ms: portolan.latency_ms } : {},
  };
}

class Unsupported extends Error {}

function readDocument(text: string, file: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    // YAML is a superset of JSON, so one parser reads both.
    parsed = parseYaml(text);
  } catch (error) {
    throw new QaError(
      "spec_error",
      // The first line only: the rest of a parse error quotes the file, and a file that is
      // not a spec may be one that holds secrets.
      `${file} is not valid JSON or YAML: ${(error as Error).message.split("\n")[0] ?? ""}`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new QaError("spec_error", `${file} is not an OpenAPI document (expected an object)`);
  }
  return parsed as Record<string, unknown>;
}

function buildOperation(input: {
  id: string;
  method: HttpMethod;
  path: string;
  op: Record<string, unknown>;
  shared: unknown[];
  root: Record<string, unknown>;
  resolver: Resolver;
  hints: OperationHints;
}): ApiOperation {
  const { id, method, path, op, root, resolver } = input;

  // An operation's parameter replaces a path-level one with the same name and place.
  const merged = new Map<string, Record<string, unknown>>();
  for (const raw of [...input.shared, ...asArray(op.parameters)]) {
    const param = asRecord(resolver.deref(raw));
    merged.set(`${String(param.in)}:${String(param.name)}`, param);
  }

  const params: ApiParam[] = [];
  for (const param of merged.values()) {
    const where = param.in;
    if (where === "cookie") {
      throw new Unsupported(`cookie parameter "${String(param.name)}" is not supported`);
    }
    if (where !== "path" && where !== "query" && where !== "header") continue;
    const name = String(param.name);
    const schema = param.schema !== undefined ? normalize(resolver.expand(param.schema)) : {};
    params.push({ name, in: where, required: where === "path" || param.required === true, schema });
  }

  for (const match of path.matchAll(/\{([^}]+)\}/g)) {
    const name = match[1] as string;
    if (!params.some((param) => param.in === "path" && param.name === name)) {
      throw new Unsupported(`path parameter {${name}} is not declared`);
    }
  }

  const body = readBody(op, resolver);
  const responses = readResponses(op, resolver);
  const { secured, security } = readSecurity(op, root);

  const operation: Omit<ApiOperation, "sha"> = {
    id,
    method,
    path,
    ...(typeof op.summary === "string" ? { summary: op.summary } : {}),
    tags: asArray(op.tags).filter((tag): tag is string => typeof tag === "string"),
    params: params.sort((a, b) => `${a.in}${a.name}`.localeCompare(`${b.in}${b.name}`)),
    ...(body !== undefined ? { body } : {}),
    responses,
    secured,
    security,
    deprecated: op.deprecated === true,
    ...(streamingOf(responses) !== undefined ? { streaming: streamingOf(responses) } : {}),
    hints: input.hints,
  };

  return { ...operation, sha: sha256(JSON.stringify(operation)) };
}

function streamingOf(responses: ApiResponse[]): "sse" | "ndjson" | undefined {
  for (const response of responses.filter((item) => /^2/.test(item.status))) {
    for (const type of response.contentTypes) {
      if (/^text\/event-stream/i.test(type)) return "sse";
      if (/^application\/(x-ndjson|jsonl|x-jsonlines|ndjson)/i.test(type)) return "ndjson";
    }
  }
  return undefined;
}

function readBody(op: Record<string, unknown>, resolver: Resolver): ApiOperation["body"] {
  if (op.requestBody === undefined) return undefined;

  const body = asRecord(resolver.deref(op.requestBody));
  const content = asRecord(body.content);
  const required = body.required === true;
  const types = Object.keys(content);
  const json = types.find((type) => /^application\/(.+\+)?json\b/i.test(type));
  const form = types.find((type) => /^application\/x-www-form-urlencoded\b/i.test(type));
  const chosen = json ?? form;

  if (chosen === undefined) {
    if (types.length === 0) return undefined;
    throw new Unsupported(
      `request body type ${types.join(", ")} is not supported (json and form are)`,
    );
  }

  const media = asRecord(content[chosen]);
  return {
    required,
    contentType: chosen,
    form: json === undefined,
    schema: media.schema !== undefined ? normalize(resolver.expand(media.schema)) : {},
  };
}

function readResponses(op: Record<string, unknown>, resolver: Resolver): ApiResponse[] {
  const responses: ApiResponse[] = [];

  for (const [status, raw] of Object.entries(asRecord(op.responses))) {
    const response = asRecord(resolver.deref(raw));
    const content = asRecord(response.content);
    const contentTypes = Object.keys(content);
    const json = contentTypes.find((type) => /json/i.test(type));
    const media = json === undefined ? undefined : asRecord(content[json]);

    responses.push({
      status,
      contentTypes,
      ...(media?.schema !== undefined ? { schema: normalize(resolver.expand(media.schema)) } : {}),
    });
  }

  return responses.sort((a, b) => a.status.localeCompare(b.status));
}

function readSecurity(
  op: Record<string, unknown>,
  root: Record<string, unknown>,
): { secured: boolean; security: ApiSecurity[] } {
  // `security: []` on an operation turns the spec's security off for it.
  const requirement = Array.isArray(op.security) ? op.security : asArray(root.security);
  const names = new Set<string>();

  for (const entry of requirement) {
    for (const name of Object.keys(asRecord(entry))) names.add(name);
  }
  if (names.size === 0) return { secured: false, security: [] };

  const schemes = asRecord(asRecord(root.components).securitySchemes);
  const security: ApiSecurity[] = [];

  for (const name of names) {
    const scheme = asRecord(schemes[name]);
    const type = String(scheme.type);
    const http = String(scheme.scheme ?? "").toLowerCase();

    if (type === "http" && http === "bearer") security.push({ kind: "bearer" });
    else if (type === "http" && http === "basic") security.push({ kind: "basic" });
    else if (type === "oauth2" || type === "openIdConnect") security.push({ kind: "bearer" });
    else if (type === "apiKey" && scheme.in === "header" && typeof scheme.name === "string") {
      security.push({ kind: "header", name: scheme.name });
    } else
      security.push({ kind: "other", description: `${type} ${String(scheme.in ?? "")}`.trim() });
  }

  return { secured: true, security };
}

function readHints(raw: unknown): OperationHints {
  const hints = asRecord(raw);
  const request = asRecord(hints.request);

  const structured = asRecord(hints.structured);

  return {
    ...(typeof hints.skip === "string" ? { skip: hints.skip } : {}),
    ...(hints.safe === true ? { safe: true } : {}),
    ...(typeof hints.samples === "number" ? { samples: hints.samples } : {}),
    ...(typeof hints.min_pass_rate === "number" ? { min_pass_rate: hints.min_pass_rate } : {}),
    ...(isRecord(hints.stream) ? { stream: hints.stream } : {}),
    ...(typeof structured.path === "string" && isRecord(structured.schema)
      ? { structured: { path: structured.path, schema: structured.schema } }
      : {}),
    ...(Object.keys(request).length > 0
      ? {
          request: {
            ...(isRecord(request.path) ? { path: request.path } : {}),
            ...(isRecord(request.query) ? { query: request.query } : {}),
            ...(isRecord(request.headers)
              ? { headers: request.headers as Record<string, string> }
              : {}),
            ...(request.body !== undefined ? { body: request.body } : {}),
          },
        }
      : {}),
  };
}

function synthesizeId(method: string, path: string): string {
  const slug = path
    .replace(/\{([^}]+)\}/g, "by_$1")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${method.toLowerCase()}_${slug === "" ? "root" : slug}`;
}

/**
 * Follow `$ref`s inside one document, and into other local files.
 *
 * A reference that points back into a schema being expanded becomes `{}` (any
 * value), so a recursive schema ends instead of looping. Only local files are
 * read; a `http(s)` reference is refused rather than fetched.
 */
class Resolver {
  private readonly documents = new Map<string, Record<string, unknown>>();
  private nodes = 0;
  /** A `$ref` may read files in the spec's own folder and below, nothing else. */
  private readonly fence: string;

  constructor(
    private readonly root: Record<string, unknown>,
    private readonly file: string,
  ) {
    this.documents.set(file, root);
    this.fence = dirname(file);
  }

  /** Resolve a value that may be a `$ref`, one level. */
  deref(value: unknown, base: string = this.file): unknown {
    let current = value;
    for (let hops = 0; hops < MAX_DEPTH; hops += 1) {
      const ref = refOf(current);
      if (ref === undefined) return current;
      current = this.lookup(ref, base).value;
    }
    throw new QaError("spec_error", "a $ref chain is too long or loops");
  }

  /** Resolve every `$ref` below `value`. */
  expand(value: unknown, base: string = this.file, stack: string[] = []): unknown {
    if (stack.length > MAX_DEPTH) return {};
    this.nodes += 1;
    if (this.nodes > MAX_NODES) {
      throw new QaError(
        "spec_error",
        "the spec is too large to expand: schemas are shared so widely that they multiply out",
      );
    }

    if (Array.isArray(value)) return value.map((item) => this.expand(item, base, stack));
    if (value === null || typeof value !== "object") return value;

    const ref = refOf(value);
    if (ref !== undefined) {
      const found = this.lookup(ref, base);
      if (stack.includes(found.key)) return {};
      return this.expand(found.value, found.base, [...stack, found.key]);
    }

    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = this.expand(item, base, stack);
    }
    return result;
  }

  private lookup(ref: string, base: string): { value: unknown; key: string; base: string } {
    const [filePart, pointer = ""] = ref.split("#", 2);
    let file = base;

    if (filePart !== undefined && filePart !== "") {
      if (/^[a-z][a-z0-9+.-]*:/i.test(filePart)) {
        throw new QaError("spec_error", `$ref "${ref}" points at a URL; use a local file`);
      }
      file = isAbsolute(filePart) ? filePart : resolve(dirname(base), filePart);
      const inside = relative(this.fence, file);
      if (inside.startsWith("..") || isAbsolute(inside) || !REF_FILE.test(file)) {
        throw new QaError(
          "spec_error",
          `$ref "${ref}" leaves the spec's folder or is not a JSON or YAML file; keep referenced files beside the spec`,
        );
      }
    }

    let document = this.documents.get(file);
    if (document === undefined) {
      document = readDocument(readFileSync(file, "utf8"), file);
      this.documents.set(file, document);
    }

    let current: unknown = document;
    for (const raw of pointer.split("/").filter((part) => part !== "")) {
      const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
      if (current === null || typeof current !== "object" || !(key in current)) {
        throw new QaError("spec_error", `$ref "${ref}" does not resolve`);
      }
      current = (current as Record<string, unknown>)[key];
    }

    return { value: current, key: `${file}#${pointer}`, base: file };
  }
}

function refOf(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const ref = (value as Record<string, unknown>).$ref;
  return typeof ref === "string" ? ref : undefined;
}

/**
 * Turn OpenAPI 3.0 schema dialect into plain JSON Schema, which 3.1 already is.
 * `nullable` and boolean `exclusiveMinimum`/`exclusiveMaximum` are the differences.
 */
export function normalize(value: unknown): JsonSchema {
  return normalizeValue(value) as JsonSchema;
}

const DATA_KEYWORDS = new Set(["example", "examples", "default", "enum", "const"]);
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "definitions", "$defs"]);

function normalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item));
  if (value === null || typeof value !== "object") return value;

  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};

  for (const [key, item] of Object.entries(source)) {
    if (key === "nullable" || key === "x-nullable") continue;
    if (key === "exclusiveMinimum" && item === true && typeof source.minimum === "number") {
      result.exclusiveMinimum = source.minimum;
      continue;
    }
    if (key === "exclusiveMaximum" && item === true && typeof source.maximum === "number") {
      result.exclusiveMaximum = source.maximum;
      continue;
    }
    if ((key === "exclusiveMinimum" || key === "exclusiveMaximum") && typeof item === "boolean") {
      continue;
    }
    if (
      (key === "minimum" && source.exclusiveMinimum === true) ||
      (key === "maximum" && source.exclusiveMaximum === true)
    ) {
      continue;
    }
    if (DATA_KEYWORDS.has(key)) {
      // `example`, `default`, `enum`: data, not schemas, so nothing inside is rewritten.
      result[key] = item;
    } else if (SCHEMA_MAPS.has(key) && isRecord(item)) {
      // A map of name -> schema. A property may be called "nullable"; it is not the keyword.
      result[key] = Object.fromEntries(
        Object.entries(item).map(([name, child]) => [name, normalizeValue(child)]),
      );
    } else {
      result[key] = normalizeValue(item);
    }
  }

  if (source.nullable === true || source["x-nullable"] === true) {
    const type = result.type;
    if (typeof type === "string") result.type = [type, "null"];
    else if (Array.isArray(type) && !type.includes("null")) result.type = [...type, "null"];
    else if (type === undefined) result.anyOf = [{ ...result }, { type: "null" }];
    if (Array.isArray(result.enum) && !result.enum.includes(null))
      result.enum = [...result.enum, null];
  }

  return result;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

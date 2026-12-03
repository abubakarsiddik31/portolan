import { Ajv2020 } from "ajv/dist/2020.js";

import type { JsonSchema } from "./openapi.js";

/**
 * Test data from a JSON Schema, with no randomness: the same schema always gives
 * the same value, so a generated case is a stable file you can review and commit.
 *
 * `${uniq}` stands in for a per-attempt token. A free-form string carries it so
 * that a create request does not collide with the one the next verify replay sends.
 */
export const UNIQ = "${uniq}";
const UNIQ_LENGTH = 10;

export type Generated = { ok: true; value: unknown } | { ok: false; reason: string };

export type GenerateOptions = {
  /** Use `example`/`default` for plain strings too. Off for a create body, where they would collide. */
  preferExamples: boolean;
};

class Unsatisfiable extends Error {}

const FORMATS: Record<string, RegExp> = {
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  date: /^\d{4}-\d{2}-\d{2}$/,
  "date-time": /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i,
  uri: /^[a-z][a-z0-9+.-]*:\/\/[^\s]+$/i,
  ipv4: /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/,
};

/** Format sample values, valid under `FORMATS`. */
const FORMAT_SAMPLES: Record<string, string> = {
  email: `qa-${UNIQ}@example.com`,
  uuid: "00000000-0000-4000-8000-000000000000",
  date: "2026-01-01",
  "date-time": "2026-01-01T00:00:00Z",
  uri: "https://example.com/qa",
  ipv4: "192.0.2.1",
  hostname: "example.com",
  password: `Qa-${UNIQ}-1!`,
};

const FORMAT_BREAKERS: Record<string, string> = {
  email: "not-an-email",
  uuid: "not-a-uuid",
  date: "2026-13-45",
  "date-time": "not-a-date-time",
  uri: "not a uri",
  ipv4: "999.1.1",
};

const PATTERN_CANDIDATES = [
  "abc",
  "a",
  "qa-test",
  "qa_test",
  "Qa-test-1",
  "123",
  "1",
  "A1b2c3",
  "ABC",
  "abc123",
  "test@example.com",
  "2026-01-01",
  "+15555550100",
  "Abcdef1!",
  "a1",
  "USD",
  "en",
];

const ajv = new Ajv2020({ allErrors: false, strict: false, validateFormats: true });
for (const [name, pattern] of Object.entries(FORMATS)) {
  ajv.addFormat(name, (value: string) => {
    if (!pattern.test(value)) return false;
    if (name === "ipv4") return value.split(".").every((part) => Number(part) <= 255);
    if (name === "date" || name === "date-time") return !Number.isNaN(Date.parse(value));
    return true;
  });
}

/** Replace `${uniq}` with a concrete token, so a value can be checked against its schema. */
export function withUniq(value: unknown, token = "qa0123abcd"): unknown {
  if (typeof value === "string") return value.split(UNIQ).join(token);
  if (Array.isArray(value)) return value.map((item) => withUniq(item, token));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        withUniq(item, token),
      ]),
    );
  }
  return value;
}

/** True when `value` (with `${uniq}` filled in) conforms to `schema`. */
export function conforms(schema: JsonSchema, value: unknown): boolean {
  const { $schema: _ignored, ...rest } = schema;
  try {
    return ajv.compile(rest)(withUniq(value)) === true;
  } catch {
    return false;
  }
}

/**
 * A value that satisfies `schema`, or the reason none could be built. The result is
 * checked against the schema before it is returned, so a caller never asserts that
 * the API should accept something the spec says is invalid.
 */
export function generateValid(schema: JsonSchema, options: GenerateOptions): Generated {
  try {
    const value = generate(schema, options, 0, 0);
    if (!conforms(schema, value)) {
      return { ok: false, reason: "a value built from the schema did not validate against it" };
    }
    return { ok: true, value };
  } catch (error) {
    if (error instanceof Unsatisfiable) return { ok: false, reason: error.message };
    throw error;
  }
}

function generate(
  schema: JsonSchema,
  options: GenerateOptions,
  depth: number,
  index: number,
): unknown {
  if (depth > 12) throw new Unsatisfiable("the schema nests too deeply to build a value");

  const merged = mergeAllOf(schema);
  const type = typeOf(merged);

  if (Object.hasOwn(merged, "const")) return merged.const;
  if (Array.isArray(merged.enum) && merged.enum.length > 0) return merged.enum[0];

  const sampled = sample(merged);
  const plainString = type === "string" && merged.format === undefined;
  if (sampled.found && (options.preferExamples || !plainString)) return sampled.value;

  if (Array.isArray(merged.oneOf) && merged.oneOf.length > 0) {
    return generate(asSchema(merged.oneOf[0]), options, depth + 1, index);
  }
  if (Array.isArray(merged.anyOf) && merged.anyOf.length > 0) {
    return generate(asSchema(merged.anyOf[0]), options, depth + 1, index);
  }

  switch (type) {
    case "string":
      return generateString(merged, index);
    case "integer":
    case "number":
      return generateNumber(merged, type === "integer");
    case "boolean":
      return true;
    case "null":
      return null;
    case "array":
      return generateArray(merged, options, depth);
    case "object":
      return generateObject(merged, options, depth);
    default:
      return "qa";
  }
}

function sample(schema: JsonSchema): { found: boolean; value?: unknown } {
  if (schema.example !== undefined) return { found: true, value: schema.example };
  if (Array.isArray(schema.examples) && schema.examples.length > 0) {
    return { found: true, value: schema.examples[0] };
  }
  if (schema.default !== undefined) return { found: true, value: schema.default };
  return { found: false };
}

function typeOf(schema: JsonSchema): string | undefined {
  const type = schema.type;
  if (typeof type === "string") return type;
  if (Array.isArray(type)) {
    const first = type.find((item) => item !== "null");
    return typeof first === "string" ? first : "null";
  }
  if (schema.properties !== undefined || schema.required !== undefined) return "object";
  if (schema.items !== undefined) return "array";
  if (schema.pattern !== undefined || schema.format !== undefined) return "string";
  if (schema.minimum !== undefined || schema.maximum !== undefined) return "number";
  return undefined;
}

function generateString(schema: JsonSchema, index: number): string {
  const min = typeof schema.minLength === "number" ? schema.minLength : 0;
  const max = typeof schema.maxLength === "number" ? schema.maxLength : Number.POSITIVE_INFINITY;
  const format = typeof schema.format === "string" ? schema.format : undefined;
  const suffix = index > 0 ? `-${index}` : "";

  if (typeof schema.pattern === "string") {
    let pattern: RegExp;
    try {
      pattern = new RegExp(schema.pattern);
    } catch {
      // `(?i)` and other non-ECMAScript syntax: leave this operation to a hand-written case.
      throw new Unsatisfiable(
        `the pattern ${schema.pattern} is not a JavaScript regex; add a seed in x-portolan-qa`,
      );
    }
    const found = PATTERN_CANDIDATES.find(
      (candidate) => pattern.test(candidate) && candidate.length >= min && candidate.length <= max,
    );
    if (found === undefined) {
      throw new Unsatisfiable(
        `no sample matches the pattern ${schema.pattern}; add a seed in x-portolan-qa`,
      );
    }
    return found;
  }

  if (format !== undefined && FORMAT_SAMPLES[format] !== undefined) {
    const sample = FORMAT_SAMPLES[format] as string;
    // A unique token does not fit a short field; a fixed value does.
    const concrete = sample.length - UNIQ.length + UNIQ_LENGTH;
    if (concrete > max) return sample.split(UNIQ).join("");
    return sample;
  }

  const base = `qa-${UNIQ}${suffix}`;
  const concrete = `qa-${"x".repeat(UNIQ_LENGTH)}${suffix}`;
  let value = base;

  if (concrete.length > max) value = "qa".slice(0, Math.max(0, max));
  if (concrete.length < min) value = `${base}${"x".repeat(min - concrete.length)}`;
  return value;
}

function generateNumber(schema: JsonSchema, integer: boolean): number {
  const min = numeric(schema.minimum);
  const max = numeric(schema.maximum);
  const above = numeric(schema.exclusiveMinimum);
  const below = numeric(schema.exclusiveMaximum);

  let value = 1;
  const floor = Math.max(
    min ?? Number.NEGATIVE_INFINITY,
    above === undefined ? Number.NEGATIVE_INFINITY : above + (integer ? 1 : 0.5),
  );
  const ceiling = Math.min(
    max ?? Number.POSITIVE_INFINITY,
    below === undefined ? Number.POSITIVE_INFINITY : below - (integer ? 1 : 0.5),
  );

  if (value < floor) value = Math.ceil(floor);
  if (value > ceiling) value = Math.floor(ceiling);

  const step = numeric(schema.multipleOf);
  if (step !== undefined && step > 0) {
    value = Math.ceil(value / step) * step;
    if (value > ceiling) value = Math.floor(ceiling / step) * step;
  }

  if (value < floor || value > ceiling)
    throw new Unsatisfiable("the numeric range admits no value");
  return value;
}

function generateArray(schema: JsonSchema, options: GenerateOptions, depth: number): unknown[] {
  const min = typeof schema.minItems === "number" ? schema.minItems : 0;
  const max = typeof schema.maxItems === "number" ? schema.maxItems : Number.POSITIVE_INFINITY;
  const item = schema.items === undefined ? undefined : asSchema(schema.items);
  if (item === undefined) return [];

  // One element shows the item shape; more only when the schema demands them.
  const count = Math.min(Math.max(min, max >= 1 ? 1 : 0), max);
  return Array.from({ length: count }, (_, index) => generate(item, options, depth + 1, index));
}

function generateObject(
  schema: JsonSchema,
  options: GenerateOptions,
  depth: number,
): Record<string, unknown> {
  const properties = asRecord(schema.properties);
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const result: Record<string, unknown> = {};

  for (const name of required) {
    const property = properties[name];
    result[name] =
      property === undefined ? "qa" : generate(asSchema(property), options, depth + 1, 0);
  }
  return result;
}

/** Fold `allOf` into one schema: properties and required add up; the rest the last wins. */
function mergeAllOf(schema: JsonSchema): JsonSchema {
  if (!Array.isArray(schema.allOf)) return schema;

  const { allOf, ...own } = schema;
  let merged: JsonSchema = { ...own };

  for (const part of allOf as unknown[]) {
    const next = mergeAllOf(asSchema(part));
    merged = {
      ...merged,
      ...next,
      properties: { ...asRecord(merged.properties), ...asRecord(next.properties) },
      required: [
        ...new Set([
          ...(Array.isArray(merged.required) ? (merged.required as string[]) : []),
          ...(Array.isArray(next.required) ? (next.required as string[]) : []),
        ]),
      ],
    };
  }

  if (Object.keys(asRecord(merged.properties)).length === 0) delete merged.properties;
  if (Array.isArray(merged.required) && merged.required.length === 0) delete merged.required;
  return merged;
}

export type Mutation = {
  /** Short and path-like, for a case id: `missing-name`, `too-long-title`. */
  name: string;
  reason: string;
  value: unknown;
};

/**
 * Values the schema forbids, each built from `valid` by breaking one thing.
 *
 * Every mutation is checked against the schema first; one that turns out to be
 * valid is dropped, so a case never expects a rejection the spec does not require.
 * With `recurse` the object's properties are broken one by one, with `missing`
 * for each required property; without it only the value itself is.
 */
export function mutations(
  schema: JsonSchema,
  valid: unknown,
  options: { recurse: boolean; limit: number },
): Mutation[] {
  const found: Mutation[] = [];
  collect(schema, valid, [], valid, options.recurse, found, 0);

  const kept: Mutation[] = [];
  const names = new Set<string>();
  for (const mutation of found) {
    if (names.has(mutation.name)) continue;
    if (conforms(schema, mutation.value)) continue;
    names.add(mutation.name);
    kept.push(mutation);
  }

  return kept.sort((a, b) => rank(a.name) - rank(b.name)).slice(0, options.limit);
}

const ORDER = ["missing", "wrong-type", "null", "too-", "below", "above", "bad-", "extra"];

function rank(name: string): number {
  const index = ORDER.findIndex((prefix) => name.startsWith(prefix));
  return index === -1 ? ORDER.length : index;
}

function collect(
  schema: JsonSchema,
  value: unknown,
  path: string[],
  root: unknown,
  recurse: boolean,
  out: Mutation[],
  depth: number,
): void {
  const merged = mergeAllOf(schema);
  const at = path.length === 0 ? "value" : path.join("-");
  const put = (name: string, reason: string, replacement: unknown): void => {
    out.push({ name: `${name}-${at}`, reason, value: replaceAt(root, path, replacement) });
  };
  const type = typeOf(merged);
  const nullable = Array.isArray(merged.type) && merged.type.includes("null");

  const wrong = wrongType(type);
  if (wrong !== undefined) put("wrong-type", `${at} is ${wrong.label}, not ${type}`, wrong.value);
  if (!nullable && type !== undefined) put("null", `${at} is null`, null);

  if (type === "string" && typeof value === "string") {
    const min = typeof merged.minLength === "number" ? merged.minLength : 0;
    const max = typeof merged.maxLength === "number" ? merged.maxLength : undefined;
    if (min >= 1) put("too-short", `${at} is shorter than minLength ${min}`, "x".repeat(min - 1));
    if (max !== undefined && max < 1000)
      put("too-long", `${at} is longer than maxLength ${max}`, "x".repeat(max + 1));
    if (typeof merged.pattern === "string")
      put("bad-pattern", `${at} does not match ${merged.pattern}`, "!!no match!!");
    const format = typeof merged.format === "string" ? merged.format : undefined;
    if (format !== undefined && FORMAT_BREAKERS[format] !== undefined) {
      put("bad-format", `${at} is not a valid ${format}`, FORMAT_BREAKERS[format]);
    }
  }

  if ((type === "integer" || type === "number") && typeof value === "number") {
    if (typeof merged.minimum === "number")
      put("below-min", `${at} is below ${merged.minimum}`, merged.minimum - 1);
    if (typeof merged.exclusiveMinimum === "number")
      put("below-min", `${at} is not above ${merged.exclusiveMinimum}`, merged.exclusiveMinimum);
    if (typeof merged.maximum === "number")
      put("above-max", `${at} is above ${merged.maximum}`, merged.maximum + 1);
    if (typeof merged.exclusiveMaximum === "number")
      put("above-max", `${at} is not below ${merged.exclusiveMaximum}`, merged.exclusiveMaximum);
  }

  if (Array.isArray(merged.enum) && merged.enum.length > 0) {
    put("bad-enum", `${at} is not one of the allowed values`, "__not_in_enum__");
  }

  if (type === "array" && Array.isArray(value)) {
    const min = typeof merged.minItems === "number" ? merged.minItems : 0;
    const max = typeof merged.maxItems === "number" ? merged.maxItems : undefined;
    if (min >= 1) put("too-few", `${at} has fewer than ${min} items`, value.slice(0, min - 1));
    if (max !== undefined && max < 50 && value.length > 0) {
      put(
        "too-many",
        `${at} has more than ${max} items`,
        Array.from({ length: max + 1 }, () => value[0]),
      );
    }
  }

  if (type === "object" && value !== null && typeof value === "object" && !Array.isArray(value)) {
    const properties = asRecord(merged.properties);

    if (merged.additionalProperties === false) {
      put("extra-field", `${at} has a property the schema does not allow`, {
        ...(value as Record<string, unknown>),
        __unexpected__: 1,
      });
    }

    if (recurse && depth < 2) {
      const required = Array.isArray(merged.required) ? (merged.required as string[]) : [];
      for (const name of required) {
        const { [name]: _removed, ...rest } = value as Record<string, unknown>;
        out.push({
          name: `missing-${[...path, name].join("-")}`,
          reason: `required property ${[...path, name].join(".")} is missing`,
          value: replaceAt(root, path, rest),
        });
      }

      for (const [name, child] of Object.entries(properties)) {
        if (!Object.hasOwn(value, name)) continue;
        collect(
          asSchema(child),
          (value as Record<string, unknown>)[name],
          [...path, name],
          root,
          recurse,
          out,
          depth + 1,
        );
      }
    }
  }
}

function wrongType(type: string | undefined): { label: string; value: unknown } | undefined {
  switch (type) {
    case "string":
      return { label: "a number", value: 12345 };
    case "integer":
    case "number":
      return { label: "text", value: "not-a-number" };
    case "boolean":
      return { label: "text", value: "not-a-boolean" };
    case "array":
      return { label: "text", value: "not-an-array" };
    case "object":
      return { label: "text", value: "not-an-object" };
    default:
      return undefined;
  }
}

function replaceAt(root: unknown, path: string[], replacement: unknown): unknown {
  if (path.length === 0) return replacement;
  const [head, ...rest] = path as [string, ...string[]];
  const source = (root !== null && typeof root === "object" ? root : {}) as Record<string, unknown>;
  return { ...source, [head]: replaceAt(source[head], rest, replacement) };
}

function numeric(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function asSchema(value: unknown): JsonSchema {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonSchema)
    : {};
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

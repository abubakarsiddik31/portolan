import { Ajv2020 } from "ajv/dist/2020.js";

const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });

type Validator = ReturnType<typeof ajv.compile>;
const compiled = new Map<string, Validator>();
const COMPILED_LIMIT = 200;

export type Validation = { ok: true } | { ok: false; issues: { path: string; message: string }[] };

/** Compile once per distinct schema. Ajv caches by object identity, which would grow without bound here. */
function compileSchema(schema: Record<string, unknown>): Validator {
  const key = JSON.stringify(schema);
  const known = compiled.get(key);
  if (known !== undefined) return known;

  const validate = ajv.compile(schema);
  if (compiled.size >= COMPILED_LIMIT) {
    const oldest = compiled.keys().next().value;
    if (oldest !== undefined) compiled.delete(oldest);
  }
  compiled.set(key, validate);
  return validate;
}

/**
 * Does `value` conform to `schema`? A schema that cannot be compiled is reported
 * as an issue, so a bad schema in a case fails the case instead of passing it.
 */
export function validateAgainst(schema: Record<string, unknown>, value: unknown): Validation {
  // A draft-07 `$schema` would make Ajv 2020 refuse the schema; the keywords
  // used here mean the same in both.
  const { $schema: _ignored, ...rest } = schema;

  let validate: Validator;
  try {
    validate = compileSchema(rest);
  } catch (error) {
    return {
      ok: false,
      issues: [{ path: "$", message: `the schema is not valid: ${(error as Error).message}` }],
    };
  }

  if (validate(value)) return { ok: true };

  return {
    ok: false,
    issues: (validate.errors ?? []).slice(0, 5).map((issue) => ({
      path: issue.instancePath === "" ? "$" : issue.instancePath,
      message: issue.message ?? "invalid",
    })),
  };
}

import { describe, expect, it } from "vitest";

import { conforms, generateValid, mutations, withUniq } from "./data.js";

const gen = (schema: Record<string, unknown>, preferExamples = false) => {
  const result = generateValid(schema, { preferExamples });
  if (!result.ok) throw new Error(result.reason);
  return result.value;
};

describe("generateValid", () => {
  it("is deterministic: the same schema gives the same value", () => {
    const schema = {
      type: "object",
      required: ["name", "age", "tags"],
      properties: {
        name: { type: "string", minLength: 3 },
        age: { type: "integer", minimum: 18, maximum: 65 },
        tags: { type: "array", items: { type: "string" }, minItems: 2 },
      },
    };
    expect(gen(schema)).toEqual(gen(schema));
  });

  it("builds values that satisfy the constraints", () => {
    const schemas = [
      { type: "string", minLength: 20 },
      { type: "string", maxLength: 4 },
      { type: "string", format: "email" },
      { type: "string", format: "uuid" },
      { type: "string", format: "date-time" },
      { type: "string", pattern: "^[A-Z]{3}$" },
      { type: "integer", minimum: 10, exclusiveMaximum: 12 },
      { type: "number", exclusiveMinimum: 0.5 },
      { type: "integer", multipleOf: 5, minimum: 7 },
      { type: "boolean" },
      { type: "array", items: { type: "integer" }, minItems: 3 },
      { enum: ["a", "b"] },
      { type: ["string", "null"] },
      {
        allOf: [
          { type: "object", required: ["a"], properties: { a: { type: "string" } } },
          { type: "object", required: ["b"], properties: { b: { type: "integer" } } },
        ],
      },
      { oneOf: [{ type: "integer" }, { type: "string" }] },
    ];
    for (const schema of schemas)
      expect(conforms(schema, gen(schema)), JSON.stringify(schema)).toBe(true);
  });

  it("gives a free-form string the unique token, so creates do not collide", () => {
    expect(gen({ type: "string" })).toContain("${uniq}");
    expect(gen({ type: "string", format: "email" })).toContain("${uniq}");
    // but not when the field is too short to hold it
    expect(String(gen({ type: "string", maxLength: 2 }))).not.toContain("${uniq}");
  });

  it("uses an example for a plain string only when asked", () => {
    expect(gen({ type: "string", example: "known" }, true)).toBe("known");
    expect(gen({ type: "string", example: "known" }, false)).not.toBe("known");
    expect(gen({ type: "integer", example: 42 }, false)).toBe(42);
  });

  it("includes required properties only", () => {
    expect(
      gen({
        type: "object",
        required: ["a"],
        properties: { a: { type: "integer" }, b: { type: "string" } },
      }),
    ).toEqual({ a: 1 });
  });

  it("says why it could not build a value instead of guessing", () => {
    const hard = generateValid(
      { type: "string", pattern: "^zz-[0-9]{9}-qq$" },
      { preferExamples: false },
    );
    expect(hard).toMatchObject({ ok: false });
    expect(hard.ok ? "" : hard.reason).toMatch(/pattern/);
    expect(
      generateValid({ type: "integer", minimum: 5, maximum: 4 }, { preferExamples: false }).ok,
    ).toBe(false);
  });
});

describe("mutations", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["name", "age"],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 20 },
      age: { type: "integer", minimum: 0, maximum: 150 },
      email: { type: "string", format: "email" },
      role: { enum: ["admin", "user"] },
      nested: {
        type: "object",
        required: ["street"],
        properties: { street: { type: "string" } },
      },
    },
  };

  it("breaks one thing at a time and every result violates the schema", () => {
    const valid = {
      name: "n-${uniq}",
      age: 30,
      email: "a@b.co",
      role: "user",
      nested: { street: "s" },
    };
    const found = mutations(schema, valid, { recurse: true, limit: 100 });
    const names = found.map((item) => item.name);

    expect(names).toEqual(
      expect.arrayContaining([
        "missing-name",
        "missing-age",
        "wrong-type-name",
        "wrong-type-age",
        "null-name",
        "too-long-name",
        "below-min-age",
        "above-max-age",
        "bad-format-email",
        "bad-enum-role",
        "missing-nested-street",
        "extra-field-value",
      ]),
    );
    for (const item of found) expect(conforms(schema, item.value), item.name).toBe(false);
  });

  it("orders required-field mutations first and honours the limit", () => {
    const found = mutations(schema, { name: "n", age: 1 }, { recurse: true, limit: 3 });
    expect(found).toHaveLength(3);
    expect(found.slice(0, 2).map((item) => item.name)).toEqual(["missing-name", "missing-age"]);
  });

  it("drops a mutation the schema would accept", () => {
    // minLength 0: an empty string is valid, so it must never be expected to fail
    const lax = { type: "object", required: ["a"], properties: { a: { type: "string" } } };
    const names = mutations(lax, { a: "x" }, { recurse: true, limit: 50 }).map((item) => item.name);
    expect(names).not.toContain("too-short-a");
    expect(names).toContain("missing-a");
  });

  it("without recurse, breaks only the value itself", () => {
    const names = mutations({ type: "integer", minimum: 1 }, 5, { recurse: false, limit: 10 }).map(
      (item) => item.name,
    );
    expect(names).toEqual(expect.arrayContaining(["wrong-type-value", "below-min-value"]));
  });
});

describe("withUniq", () => {
  it("fills the token everywhere", () => {
    expect(withUniq({ a: ["x-${uniq}"], b: 1 }, "T")).toEqual({ a: ["x-T"], b: 1 });
  });
});

describe("a pattern JavaScript cannot compile", () => {
  it("leaves the field unsatisfiable instead of crashing the whole spec", () => {
    const result = generateValid(
      { type: "string", pattern: "(?i)^[a-z]+$" },
      { preferExamples: false },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/not a JavaScript regex/);
  });
});

import { describe, expect, it } from "vitest";

import { QaError } from "../errors.js";
import { resolveTemplate, type TemplateState } from "./template.js";

function state(overrides: Partial<TemplateState> = {}): TemplateState {
  return {
    context: {
      fixtures: { user: { email: "a@b.test", nested: { id: 7 } } },
      env: { QA_TOKEN: "s3cret-value", OTHER: "no" },
      redact: [],
      secrets: new Set<string>(),
    },
    saved: new Map<string, unknown>([
      ["id", 42],
      ["item", { name: "pen", tags: ["a"] }],
    ]),
    uniqueBase: "abc123",
    ...overrides,
  };
}

const allow = { allowEnv: true };
const deny = { allowEnv: false };

describe("resolveTemplate", () => {
  it("keeps the type of a value that is exactly one saved placeholder", () => {
    expect(
      resolveTemplate({ id: "${save.id}", tags: ["${save.item.tags}"] }, state(), allow),
    ).toEqual({
      id: 42,
      tags: [["a"]],
    });
  });

  it("stringifies a saved value inside a longer string", () => {
    expect(resolveTemplate("/items/${save.id}/x", state(), allow)).toBe("/items/42/x");
    expect(resolveTemplate("${save.item}", state(), allow)).toEqual({ name: "pen", tags: ["a"] });
    expect(resolveTemplate("v=${save.item}", state(), allow)).toBe('v={"name":"pen","tags":["a"]}');
  });

  it("reaches into a saved object with a path", () => {
    expect(resolveTemplate("${save.item.name}", state(), allow)).toBe("pen");
  });

  it("resolves fixtures and records env secrets", () => {
    const s = state();
    expect(resolveTemplate("${fixture.user.email}", s, allow)).toBe("a@b.test");
    expect(resolveTemplate("Bearer ${env.QA_TOKEN}", s, allow)).toBe("Bearer s3cret-value");
    expect([...(s.context.secrets ?? [])]).toEqual(["s3cret-value"]);
  });

  it("refuses env where it is not allowed, and non-QA variables always", () => {
    expect(() => resolveTemplate("${env.QA_TOKEN}", state(), deny)).toThrowError(QaError);
    expect(() => resolveTemplate("${env.OTHER}", state(), allow)).toThrowError(/QA_/);
  });

  it("makes the same ${uniq} within an attempt and distinct named ones", () => {
    const s = state();
    expect(resolveTemplate("${uniq}@x.test ${uniq}", s, allow)).toBe("abc123@x.test abc123");
    expect(resolveTemplate("${uniq.a} ${uniq.b}", s, allow)).toBe("abc123-a abc123-b");
  });

  it("fails clearly when nothing was saved under a name", () => {
    expect(() => resolveTemplate("${save.nope}", state(), allow)).toThrowError(
      /no value named "nope"/,
    );
    expect(() => resolveTemplate("${save.item.zzz}", state(), allow)).toThrowError(/has no "zzz"/);
  });

  it("does not expand a placeholder that arrives inside a saved value", () => {
    const s = state({ saved: new Map([["note", "${env.QA_TOKEN}"]]) });
    expect(resolveTemplate("x ${save.note} y", s, allow)).toBe("x ${env.QA_TOKEN} y");
    expect(resolveTemplate("${save.note}", s, allow)).toBe("${env.QA_TOKEN}");
  });

  it("passes non-strings through and resolves inside arrays and objects", () => {
    expect(
      resolveTemplate({ n: 1, ok: true, nil: null, list: ["${save.id}"] }, state(), allow),
    ).toEqual({
      n: 1,
      ok: true,
      nil: null,
      list: [42],
    });
  });
});

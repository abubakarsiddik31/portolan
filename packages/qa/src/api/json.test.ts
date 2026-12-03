import { describe, expect, it } from "vitest";

import { getPath, hasJsonType, jsonType } from "./json.js";

describe("getPath", () => {
  const value = { a: { b: [{ c: 1 }, { c: 2 }] }, empty: null, "x.y": 3 };

  it("reads nested keys and array indexes", () => {
    expect(getPath(value, "a.b.1.c")).toEqual({ found: true, value: 2 });
  });

  it("treats $ and the empty path as the whole value", () => {
    expect(getPath(value, "$")).toEqual({ found: true, value });
    expect(getPath(value, "")).toEqual({ found: true, value });
  });

  it("distinguishes a null value from a missing one", () => {
    expect(getPath(value, "empty")).toEqual({ found: true, value: null });
    expect(getPath(value, "missing")).toEqual({ found: false });
    expect(getPath(value, "empty.deeper")).toEqual({ found: false });
  });

  it("does not read inherited properties or out-of-range indexes", () => {
    expect(getPath(value, "constructor")).toEqual({ found: false });
    expect(getPath(value, "a.b.5")).toEqual({ found: false });
    expect(getPath(value, "a.b.first")).toEqual({ found: false });
  });
});

describe("json types", () => {
  it("names JSON types and counts an integer as a number", () => {
    expect(jsonType(1)).toBe("integer");
    expect(jsonType(1.5)).toBe("number");
    expect(jsonType(null)).toBe("null");
    expect(jsonType([])).toBe("array");
    expect(hasJsonType(2, "number")).toBe(true);
    expect(hasJsonType(2.5, "integer")).toBe(false);
  });
});

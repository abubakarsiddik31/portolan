export type PathLookup = { found: true; value: unknown } | { found: false };

/**
 * Read a dot path out of a JSON value: `items.0.id`. `$` (or an empty path) is
 * the value itself. A numeric segment indexes an array; any other segment is an
 * object key. There are no wildcards or filters on purpose: a path names one
 * value, so a check on it means one thing.
 */
export function getPath(value: unknown, path: string): PathLookup {
  if (path === "$" || path === "") return { found: true, value };

  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return { found: false };
      const index = Number(segment);
      if (index >= current.length) return { found: false };
      current = current[index];
      continue;
    }

    if (current !== null && typeof current === "object") {
      if (!Object.hasOwn(current, segment)) return { found: false };
      current = (current as Record<string, unknown>)[segment];
      continue;
    }

    return { found: false };
  }

  return { found: true, value: current };
}

/** The JSON type name a schema would use for a value. */
export function jsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

/** True when `value` is of JSON type `type`; an integer is also a number. */
export function hasJsonType(value: unknown, type: string): boolean {
  const actual = jsonType(value);
  return actual === type || (type === "number" && actual === "integer");
}

/**
 * A model often returns JSON as a string, sometimes inside a markdown fence. The
 * value is parsed as JSON; a fence around it is stripped, because the content is
 * what is under test and not whether the model added a wrapper.
 */
export function parseJsonValue(
  value: unknown,
): { ok: true; value: unknown } | { ok: false; reason: string } {
  if (typeof value !== "string") return { ok: true, value };

  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i.exec(value);
  try {
    return { ok: true, value: JSON.parse(fenced?.[1] ?? value) };
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
}

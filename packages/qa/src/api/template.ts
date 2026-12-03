import { randomUUID } from "node:crypto";

import { QaError } from "../errors.js";
import { type ResolveContext, resolveValues } from "../fixtures.js";
import { getPath } from "./json.js";

/** `${fixture.a.b}`, `${env.QA_X}`, `${save.id}`, `${uniq}` and `${uniq.name}`. */
const TOKEN = /\$\{(fixture|env|save|uniq)(?:\.([A-Za-z0-9_.-]+))?\}/g;
const WHOLE_SAVE = /^\$\{save\.([A-Za-z0-9_.-]+)\}$/;

export type TemplateState = {
  /** Fixtures, environment, redaction and the secret collector. */
  context: ResolveContext;
  /** Values earlier steps saved from responses. */
  saved: Map<string, unknown>;
  /** Makes `${uniq}` values differ between attempts. */
  uniqueBase: string;
};

/** A short per-attempt token, lowercase and alphanumeric so it fits a name or an email. */
export function newUniqueBase(): string {
  return randomUUID().replace(/-/g, "").slice(0, 10);
}

export type ResolveOptions = {
  /** Whether `${env.*}` may resolve. Off for a URL, which leaves the machine. */
  allowEnv: boolean;
};

/**
 * Resolve placeholders in any JSON value in one pass, so a value that comes back
 * from a response or an environment variable is never scanned for placeholders.
 *
 * A string that is exactly one `${save.name}` keeps the saved value's type, so a
 * number saved from one response is a number in the next request's body.
 */
export function resolveTemplate(
  value: unknown,
  state: TemplateState,
  options: ResolveOptions,
): unknown {
  if (typeof value === "string") return resolveString(value, state, options);
  if (Array.isArray(value)) return value.map((item) => resolveTemplate(item, state, options));

  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = resolveTemplate(item, state, options);
    }
    return result;
  }

  return value;
}

function resolveString(value: string, state: TemplateState, options: ResolveOptions): unknown {
  const whole = WHOLE_SAVE.exec(value);
  if (whole?.[1] !== undefined) return lookupSaved(whole[1], state);

  return value.replace(TOKEN, (match, scope: string, path: string | undefined) => {
    if (scope === "save") {
      if (path === undefined) {
        throw new QaError("invalid_request", "${save} needs a name, e.g. ${save.id}");
      }
      return text(lookupSaved(path, state));
    }

    if (scope === "uniq") {
      return path === undefined ? state.uniqueBase : `${state.uniqueBase}-${path}`;
    }

    // fixture and env go through the shared resolver, which checks that only
    // QA_* variables are read and records every secret it hands back.
    return String(
      resolveValues(match, { ...state.context, allowEnv: options.allowEnv && scope === "env" }),
    );
  });
}

function lookupSaved(path: string, state: TemplateState): unknown {
  const [name, ...rest] = path.split(".");
  const saved = name === undefined ? undefined : state.saved.get(name);
  if (name === undefined || !state.saved.has(name)) {
    throw new QaError(
      "invalid_request",
      `no value named "${name ?? path}" was saved by an earlier step`,
      { known: [...state.saved.keys()], missing: name },
    );
  }

  if (rest.length === 0) return saved;
  const found = getPath(saved, rest.join("."));
  if (!found.found) {
    throw new QaError("invalid_request", `saved value "${name}" has no "${rest.join(".")}"`);
  }
  return found.value;
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  return typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
}

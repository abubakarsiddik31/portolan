import type { OpDef, SiteMap, UrlImpl } from "@abubakarsiddiik/protocol";
import type { Substrate } from "@abubakarsiddiik/substrate";

import { checkPost, extract, validateReturns } from "./extract.js";
import { recognizeState } from "./state.js";
import { fillRoute } from "./template.js";

export type UrlRunInput = {
  map: SiteMap;
  op: OpDef;
  params: Record<string, unknown>;
  substrate: Substrate;
  /** Override the map's origin, e.g. a fixture on an ephemeral port. */
  baseUrl?: string;
};

export type UrlRunResult =
  | { ok: true; result: unknown; state: string; url: string }
  | {
      ok: false;
      code: "op_broken" | "invalid_params";
      message: string;
      details?: Record<string, unknown>;
    };

/**
 * Run a `url` op: fill the route template, navigate, check the
 * postconditions, extract the return value, and validate it.
 *
 * The `url` tier is read-only. A write must use `ui` or `http`, because a
 * navigation has no outcome check and no confirmation step.
 */
export async function runUrlOp(input: UrlRunInput): Promise<UrlRunResult> {
  const { map, op, params, substrate, baseUrl } = input;

  if (op.effect !== "read") {
    return {
      ok: false,
      code: "op_broken",
      message: `op "${op.name}" is ${op.effect}; the url tier is read-only`,
    };
  }

  const impl = op.impls.find((candidate): candidate is UrlImpl => candidate.tier === "url");
  if (impl === undefined) {
    return { ok: false, code: "op_broken", message: `op "${op.name}" has no url impl` };
  }

  const route = fillRoute(impl.route, params);
  if (route === undefined) {
    return {
      ok: false,
      code: "invalid_params",
      message: `missing param in "${impl.route}"`,
    };
  }

  const base = baseUrl ?? map.origins[0];
  if (base === undefined) {
    return { ok: false, code: "op_broken", message: `site "${map.site}" has no origin` };
  }

  const url = route.startsWith("http") ? route : new URL(route, base).toString();
  // An op with no postcondition (a discovered link) proves nothing but that
  // the navigation worked. When its target state has marks, it must land
  // there: a redirect to sign-in or an error page does not pass. The first
  // capture is taken at once to keep the tier fast; only a page that misses
  // (often one still loading) is settled and checked again. An op with its
  // own postconditions is judged by those, and unmarked targets keep the
  // unchecked navigation.
  const targets = map.states.filter((state) => op.to.includes(state.id));
  const checked =
    op.post.length === 0 && targets.length > 0 && targets.every((state) => state.marks.length > 0);
  let view = await substrate.goto(url, { settle: false });

  if (checked) {
    const inTarget = (candidate: typeof view) => {
      const match = recognizeState(map, candidate.snapshot);
      return match !== undefined && op.to.includes(match.state.id);
    };
    if (!inTarget(view) && typeof substrate.settle === "function") {
      view = await substrate.settle();
    }
    if (!inTarget(view)) {
      const landed = recognizeState(map, view.snapshot);
      const asked = trimPath(new URL(url).pathname);
      const at = trimPath(new URL(view.snapshot.url).pathname);
      // Another known state, or a redirect away from the requested path (to
      // sign-in, say), is a failure. An unknown page at the requested path is
      // a state the map has not caught up with, not a broken op.
      if (landed !== undefined || at !== asked) {
        return {
          ok: false,
          code: "op_broken",
          message: `op "${op.name}" should land on ${op.to.join(" or ")}, but ${at} is ${
            landed?.state.id ?? "no known state"
          }`,
        };
      }
    }
  }

  for (const check of op.post) {
    const failure = checkPost(check, map, view);
    if (failure !== undefined) {
      return { ok: false, code: "op_broken", message: failure };
    }
  }

  const extracted = extract(impl.extract, view);
  if (!extracted.ok) {
    return {
      ok: false,
      code: "op_broken",
      message: extracted.message,
      ...(extracted.details !== undefined ? { details: extracted.details } : {}),
    };
  }

  const validated = validateReturns(op, extracted.value);
  if (!validated.ok) {
    return {
      ok: false,
      code: "op_broken",
      message: validated.message,
      ...(validated.details !== undefined ? { details: validated.details } : {}),
    };
  }

  const finalState = recognizeState(map, view.snapshot);

  return {
    ok: true,
    result: validated.value,
    state: finalState?.state.id ?? "unknown",
    url: view.snapshot.url,
  };
}

function trimPath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

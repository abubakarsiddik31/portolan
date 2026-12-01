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
  // A target state with marks says what the page must show. Capture it only
  // once the page has settled, then require it: a spinner, a redirect to
  // sign-in, or an error page must not pass as the state. Maps whose states
  // have no marks keep the fast, unchecked navigation.
  const targets = map.states.filter((state) => op.to.includes(state.id));
  const checked = targets.length > 0 && targets.every((state) => state.marks.length > 0);
  const view = await substrate.goto(url, { settle: checked });

  if (checked) {
    const landed = recognizeState(map, view.snapshot);
    if (landed === undefined || !op.to.includes(landed.state.id)) {
      return {
        ok: false,
        code: "op_broken",
        message: `op "${op.name}" should land on ${op.to.join(" or ")}, but ${
          new URL(view.snapshot.url).pathname
        } is ${landed?.state.id ?? "no known state"}`,
      };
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

import type { SiteMap } from "@abubakarsiddiik/protocol";
import { checkPost, matchingNodes } from "@abubakarsiddiik/runtime";
import type { SemanticNode } from "@abubakarsiddiik/substrate";

import type { QaCheck, QaLocator } from "./spec.js";
import type { QaSubstrate, QaView } from "./types.js";

export type CheckOutcome =
  | { ok: true }
  | { ok: false; message: string; expected?: unknown; actual?: unknown };

export async function evaluateCheck(input: {
  check: QaCheck;
  view: QaView;
  substrate: QaSubstrate;
  map?: SiteMap;
}): Promise<CheckOutcome> {
  const { check, view, substrate, map } = input;

  if ("url" in check) return matchUrl(check.url, view.snapshot.url);

  if ("text" in check) {
    const page = await substrate.read();
    const normalized = check.text.normalize === "text";
    const ok = normalized
      ? normalizeText(page.text).includes(normalizeText(check.text.contains))
      : page.text.includes(check.text.contains);
    if (ok) return { ok: true };
    // Say when only case or line breaks stood in the way, so the author knows the fix.
    const hint =
      !normalized && normalizeText(page.text).includes(normalizeText(check.text.contains))
        ? '; it does match ignoring case and whitespace: add "normalize": "text"'
        : "";
    return {
      ok: false,
      message: `page text did not contain "${check.text.contains}"${hint}`,
      expected: check.text.contains,
    };
  }

  if ("visible" in check) {
    const nodes = findNodes(view.snapshot.nodes, check.visible);
    return nodes.length > 0
      ? { ok: true }
      : { ok: false, message: "expected a locator to be visible", expected: check.visible };
  }

  if ("absent" in check) {
    const nodes = findNodes(view.snapshot.nodes, check.absent);
    if (nodes.length === 0) return { ok: true };

    const node = nodes[0];
    const ref = node === undefined ? undefined : view.refs.byNode.get(node.nodeId)?.ref;

    return {
      ok: false,
      message: `expected locator to be absent, but it resolved${ref === undefined ? "" : ` as ${ref}`}`,
      expected: { absent: check.absent },
      actual: {
        resolved: check.absent,
        ...(ref !== undefined ? { ref } : {}),
        ...(node !== undefined ? { role: node.role, name: node.name } : {}),
      },
    };
  }

  if ("value" in check) {
    const node = findNodes(view.snapshot.nodes, check.value.target)[0];
    if (node === undefined) {
      return {
        ok: false,
        message: "value check target did not resolve",
        expected: check.value.equals,
      };
    }

    const ref = view.refs.byNode.get(node.nodeId)?.ref;
    if (ref === undefined) {
      return { ok: false, message: "value check target has no ref" };
    }

    const current = (await substrate.read(ref)).text;
    return current === check.value.equals
      ? { ok: true }
      : {
          ok: false,
          message: "value did not match",
          expected: check.value.equals,
          actual: current,
        };
  }

  if ("map_post" in check) {
    if (map === undefined) {
      return { ok: false, message: "map_post check needs a map" };
    }

    const op = map.ops.find((candidate) => candidate.name === check.map_post.op);
    if (op === undefined) {
      return { ok: false, message: `map_post op "${check.map_post.op}" is not in the map` };
    }

    for (const post of op.post) {
      const failure = checkPost(post, map, view);
      if (failure !== undefined) {
        return { ok: false, message: failure, expected: post };
      }
    }

    return { ok: true };
  }

  return { ok: false, message: "unknown check" };
}

/** Lower case, with every run of whitespace (line breaks too) as one space. */
export function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Resolve a QA locator. It is a map locator plus `name_contains`, a
 * case-insensitive part of the accessible name, applied before `ordinal`.
 */
export function findNodes(nodes: SemanticNode[], locator: QaLocator): SemanticNode[] {
  if (locator.name_contains === undefined) return matchingNodes(nodes, locator);
  const { ordinal, name_contains: part, ...rest } = locator;
  const wanted = normalizeText(part);
  const matches = matchingNodes(nodes, rest).filter((node) =>
    normalizeText(node.name).includes(wanted),
  );
  if (ordinal === undefined) return matches;
  const selected = matches[ordinal];
  return selected === undefined ? [] : [selected];
}

/** A pattern that names a query or a fragment is matched against the whole URL, not the path. */
export function matchesWholeUrl(pattern: string): boolean {
  return pattern.includes("\\?") || pattern.includes("#");
}

export type UrlSpec = string | { pathname?: string; query?: Record<string, string>; hash?: string };

/**
 * Match a URL. A string is a regex on the path, or on path, query and hash when
 * it contains `\?` or `#`. The object form checks each part it names: a regex
 * on the path, exact query values, and a regex on the fragment.
 */
export function matchUrl(spec: UrlSpec, url: string): CheckOutcome {
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }
  const path = parsed?.pathname ?? url;

  if (typeof spec === "string") {
    const target =
      matchesWholeUrl(spec) && parsed !== undefined
        ? `${path}${parsed.search}${parsed.hash}`
        : path;
    if (new RegExp(spec).test(target)) return { ok: true };
    // A path-only check that would pass on the full URL: say the query was left out.
    const full = parsed === undefined ? target : `${path}${parsed.search}${parsed.hash}`;
    const hint =
      full !== target && new RegExp(spec).test(full)
        ? `; the pattern matches the full URL "${full}", but a pattern without \\? or # is checked against the path only (use { "query": {...} } or put \\? in the pattern)`
        : "";
    return {
      ok: false,
      message: `url "${target}" did not match ${spec}${hint}`,
      expected: spec,
      actual: target,
    };
  }

  if (spec.pathname !== undefined && !new RegExp(spec.pathname).test(path)) {
    return {
      ok: false,
      message: `url path "${path}" did not match ${spec.pathname}`,
      expected: spec,
      actual: path,
    };
  }

  for (const [key, want] of Object.entries(spec.query ?? {})) {
    const got = parsed?.searchParams.get(key) ?? null;
    if (got !== want) {
      return {
        ok: false,
        message: `url query ${key} was ${got === null ? "absent" : `"${got}"`}, expected "${want}"`,
        expected: spec,
        actual: parsed?.search ?? "",
      };
    }
  }

  if (spec.hash !== undefined) {
    const got = (parsed?.hash ?? "").replace(/^#/, "");
    if (!new RegExp(spec.hash).test(got)) {
      return {
        ok: false,
        message: `url hash "${got}" did not match ${spec.hash}`,
        expected: spec,
        actual: got,
      };
    }
  }

  return { ok: true };
}

function pathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

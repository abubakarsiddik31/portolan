import type { Locator, SiteMap, StateDef } from "@abubakarsiddiik/protocol";
import { cleanName, type SemanticNode, type Snapshot } from "@abubakarsiddiik/substrate";

export type StateMatch = {
  state: StateDef;
  /** Number of marks that matched; more marks means more specific. */
  marks: number;
};

const FORM_ROLES = new Set([
  // A file input surfaces as a button whose accessible name is its label.
  "button",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "checkbox",
  "radio",
  "spinbutton",
  "slider",
  "switch",
]);

/**
 * Which state is this document in?
 *
 * A state matches when its URL pattern matches and every mark is present and
 * every `not` locator is absent. When several states match, the one with more
 * marks wins, then the one with a URL. A tie keeps declaration order.
 */
export function recognizeState(map: SiteMap, snapshot: Snapshot): StateMatch | undefined {
  const candidates: StateMatch[] = [];

  for (const state of map.states) {
    if (state.url !== undefined && !matchUrl(state.url, snapshot.url)) continue;
    if (!state.marks.every((locator) => matchesLocator(snapshot.nodes, locator))) {
      continue;
    }
    if (state.not?.some((locator) => matchesLocator(snapshot.nodes, locator)) === true) {
      continue;
    }

    candidates.push({ state, marks: state.marks.length });
  }

  candidates.sort(
    (a, b) =>
      b.marks - a.marks ||
      (a.state.url === undefined ? 1 : 0) - (b.state.url === undefined ? 1 : 0),
  );

  return candidates[0];
}

export function matchesLocator(nodes: SemanticNode[], locator: Locator): boolean {
  return matchingNodes(nodes, locator).length > 0;
}

export type MatchOptions = {
  /** Default true. Extraction sets false so hidden options and cells are readable. */
  visibleOnly?: boolean;
};

/**
 * Resolve a map locator against a semantic snapshot.
 *
 * `test_id` matches the author's hook, `label` matches a form control by its
 * accessible name, and `role` matches with optional `name` / `name_re`, or
 * `icon` for a control with no name.
 * `ctx` and `attr` are extraction hints, not identity, so they are ignored.
 */
export function matchingNodes(
  nodes: SemanticNode[],
  locator: Locator,
  options: MatchOptions = {},
): SemanticNode[] {
  const visibleOnly = options.visibleOnly ?? true;

  const matches = nodes.filter((node) => {
    if (visibleOnly && !node.visible) return false;

    if (locator.test_id !== undefined) {
      return node.test_id === locator.test_id;
    }

    if (locator.label !== undefined) {
      return cleanName(node.name) === cleanName(locator.label) && FORM_ROLES.has(node.role);
    }

    if (locator.role === undefined || node.role !== locator.role) return false;
    // An icon names a control only while the page gives it no name of its own.
    if (locator.icon !== undefined && (node.name.length > 0 || node.icon !== locator.icon)) {
      return false;
    }
    // Both sides cleaned: a map recorded with a zero-width space or stray
    // whitespace in a name still matches the cleaned name the engine reports.
    if (locator.name !== undefined && cleanName(node.name) !== cleanName(locator.name)) {
      return false;
    }
    if (locator.name_re !== undefined && !new RegExp(locator.name_re).test(node.name)) {
      return false;
    }

    return true;
  });

  if (locator.ordinal === undefined) return matches;

  const selected = matches[locator.ordinal];
  return selected === undefined ? [] : [selected];
}

/** Match a path pattern such as `/p/:id` or `/search` against a URL. */
export function matchUrl(pattern: string, url: string): boolean {
  let pathname: string;

  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url;
  }

  const path = pattern.split("?")[0] ?? "";
  const patternParts = path.split("/");
  const urlParts = pathname.split("/");

  if (patternParts.length !== urlParts.length) return false;

  return patternParts.every((part, index) => {
    const actual = urlParts[index];
    if (actual === undefined) return false;
    if (part === "*") return true;
    if (part.startsWith(":")) return actual.length > 0;
    return part === actual;
  });
}

import type {
  Effect,
  JsonSchema,
  Locator,
  OpContext,
  OpDef,
  StateDef,
  UiStep,
} from "@abubakarsiddiik/protocol";
import { DESTRUCTIVE_VERBS, isIdLike, stableLabel, templateName } from "@abubakarsiddiik/protocol";
import {
  controlLabel,
  emptyReason,
  type SemanticNode,
  type Snapshot,
  type Substrate,
} from "@abubakarsiddiik/substrate";

import { slug, uniqueName } from "./draft.js";
import { type ApiCall, clusterEndpoints, type Endpoint } from "./endpoints.js";
import { routeShape } from "./routes.js";
import type { DraftTask, OpProposal, SurfaceAction } from "./types.js";

export type DomDiscoverOptions = {
  site: string;
  url: string;
  substrate: Substrate;
  /** Pages to visit, including the start page. Default 10. */
  maxPages?: number;
  /** Candidate ops before the crawl stops. Default 100. */
  maxOps?: number;
  /** Follow only links on the start origin. Default true. */
  sameOrigin?: boolean;
  /** More entry points, crawled in the same discovery as `url`. */
  urls?: string[];
  /** Queue the links found on a page. Default true; false visits only the entry points. */
  follow?: boolean;
  /** Names and link targets already in the map, so an update does not duplicate them. */
  reserved?: { names?: string[]; linkTargets?: string[] };
  /** Routes the app is known to have, to report the ones the crawl did not reach. */
  routes?: string[];
  /** The site's sign-in path, so a page that ended there is reported as such. */
  loginPath?: string;
};

export type DomDiscovery = {
  origins: string[];
  states: StateDef[];
  proposals: OpProposal[];
  tasks: DraftTask[];
  /** Every interactive element seen, for the capability ledger. */
  surface: SurfaceAction[];
  /** The API endpoints the pages called, from their own network traffic. */
  endpoints?: Endpoint[];
  visited: string[];
  /** State ids of the pages this crawl reached, so a partial crawl can tell stale from unvisited. */
  pages: string[];
  /** Set when the crawl stopped at a limit with pages still queued. */
  truncated?: { limit: "max-pages" | "max-ops"; value: number; queued: number };
  /** Known routes (see `routes`) no visited page matched. */
  unreached?: string[];
  /** Pages that showed no controls, or ended on sign-in, and why. */
  empty?: Array<{ url: string; code: string; reason: string }>;
  /**
   * Record pages folded into one parametrised state (`/page/:slug`), with the
   * per-record state ids they replace and the op that now opens them.
   */
  collapsed?: CollapsedRoute[];
};

export type CollapsedRoute = {
  state: string;
  pattern: string;
  param: string;
  /** The per-record state ids this state replaces. */
  instances: string[];
  /** The parametrised link op, when this crawl proposed one. */
  op?: string;
};

const INPUT_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
]);

const GENERIC_SUBMITS = new Set([
  "submit",
  "save",
  "send",
  "continue",
  "next",
  "go",
  "done",
  "apply",
]);

const SUBMIT_VERBS =
  /^(log ?in|sign ?in|signin|submit|save|continue|create|search|checkout|apply|send|next|done|update|filter)[!.,]?$/i;

/** A link whose path ends the session or removes data is recorded, never followed. */
const DESTRUCTIVE = new RegExp(
  `/(logout|signout|sign-out|${DESTRUCTIVE_VERBS.join("|")})(/|$|\\?)`,
  "i",
);

type NodeIndex = {
  byId: Map<string, SemanticNode>;
  parents: Map<string, string>;
  ordinals: Map<string, number>;
};

const LANDMARKS = new Set(["banner", "navigation", "complementary", "contentinfo"]);

/**
 * Discover a first map from the live DOM.
 *
 * Breadth first over same-origin links: every page becomes a URL-only state,
 * every navigation link a `url` read op, and every form a `ui` op (or a `url`
 * op when it submits with GET). Forms are never submitted here: discovery is
 * read-only, so a recorded run is still how a write gets proven.
 */
export async function discoverDom(options: DomDiscoverOptions): Promise<DomDiscovery> {
  const start = new URL(options.url);
  const maxPages = options.maxPages ?? 10;
  const maxOps = options.maxOps ?? 100;
  const sameOrigin = options.sameOrigin ?? true;

  const states = new Map<string, StateDef>();
  const proposals: OpProposal[] = [];
  const tasks: DraftTask[] = [];
  const visited: string[] = [];
  const empty: NonNullable<DomDiscovery["empty"]> = [];
  /** Marks proposed per state, and how many visits agreed on them. */
  const marked = new Map<string, { marks: StateDef["marks"]; visits: number }>();
  /** URL patterns that rendered as an error page. */
  const errorPatterns = new Set<string>();
  const pages = new Set<string>();
  const surface: SurfaceAction[] = [];
  const apiCalls: ApiCall[] = [];
  const surfaceSeen = new Map<string, SurfaceAction>();
  const seenPages = new Set<string>();
  const usedNames = new Set<string>(options.reserved?.names ?? []);
  const linkTargets = new Set<string>(options.reserved?.linkTargets ?? []);
  const follow = options.follow ?? true;
  const queue: Array<{ url: string; depth: number }> = [
    { url: start.toString(), depth: 0 },
    ...(options.urls ?? []).map((url) => ({ url: new URL(url).toString(), depth: 0 })),
  ];
  const enqueue = (url: string, depth: number): void => {
    if (follow) queue.push({ url, depth });
  };

  while (queue.length > 0 && visited.length < maxPages && proposals.length < maxOps) {
    const next = queue.shift();
    if (next === undefined) break;

    const key = pageKey(next.url);
    if (seenPages.has(key)) continue;
    seenPages.add(key);

    let view: Awaited<ReturnType<Substrate["goto"]>>;
    try {
      view = await options.substrate.goto(next.url);
    } catch (error) {
      tasks.push({
        id: `task_${tasks.length + 1}`,
        kind: "resolve_route",
        source: "dom",
        message: `could not open ${next.url}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
      continue;
    }

    const snapshot = view.snapshot;
    const current = new URL(snapshot.url);
    if (sameOrigin && current.origin !== start.origin) continue;

    visited.push(snapshot.url);
    const why = emptyReason(
      view,
      options.loginPath !== undefined ? { loginPath: options.loginPath } : {},
    );
    // A crawl that follows a public "Log in" link lands on a sign-in page on
    // purpose; only a redirect there, or the recipe's own path, means signed out.
    const redirected = pageKey(snapshot.url) !== pageKey(next.url);
    if (
      why !== undefined &&
      (why.code !== "sign_in" || redirected || options.loginPath !== undefined)
    ) {
      empty.push({ url: snapshot.url, code: why.code, reason: why.message });
    } else if (why === undefined && view.unsettled?.waitingFor !== undefined) {
      // It has controls, but never showed the wait-for: a selector that does
      // not match costs the whole settle budget on every page.
      empty.push({
        url: snapshot.url,
        code: "loading",
        reason: `page on ${current.pathname}${current.search} never showed ${view.unsettled.waitingFor} (the wait-for); check the selector, or raise settleMs`,
      });
    }
    const index = indexNodes(snapshot.nodes);

    // An error or not-found page links back to home and little else. Mapping
    // those links publishes ops that prove nothing (#197's open_home).
    const failure = errorPage(snapshot);
    if (failure !== undefined) {
      // Its own API calls belong to no state; drained so the next page does not inherit them.
      await options.substrate.drainApiCalls?.();
      errorPatterns.add(pathPattern(current.pathname));
      tasks.push({
        id: `task_${tasks.length + 1}`,
        kind: "resolve_route",
        source: "dom",
        message: `${current.pathname} looks like an error page ("${failure}"); its links and forms were not mapped`,
      });
      continue;
    }

    const from = stateFor(snapshot.url, states);
    pages.add(from.id);
    // A state gets marks only from pages that are what they claim to be: not
    // a sign-in page the crawl was redirected to.
    if (why?.code !== "sign_in") markState(from, snapshot, marked);

    // What loading the page asked the backend for.
    for (const effect of (await options.substrate.drainApiCalls?.()) ?? []) {
      apiCalls.push({ page: from.id, effect });
    }

    const recordSurface = (action: SurfaceAction): void => {
      const key =
        action.kind === "link" && action.target !== undefined
          ? `link\u0000${action.target}`
          : // The same label in another panel is another control, so the panel is part of the key.
            `${action.page}\u0000${action.kind}\u0000${action.name.toLowerCase()}\u0000${action.context?.section ?? ""}`;
      const seen = surfaceSeen.get(key);
      if (seen !== undefined) {
        // Enabled on any visit of the state means the control can be used.
        if (seen.disabled === true && action.disabled !== true) delete seen.disabled;
        return;
      }
      surfaceSeen.set(key, action);
      surface.push(action);
    };

    for (const node of snapshot.nodes) {
      if (proposals.length >= maxOps) break;
      // An icon-only link is named by its icon: `[icon: settings]`.
      const label = controlLabel(node);
      if (node.role !== "link" || !node.visible || label.length === 0) continue;

      const href = linkHref(node);
      if (href === undefined) continue;
      if (!isFollowable(href)) continue;

      let target: URL;
      try {
        target = new URL(href, snapshot.url);
      } catch {
        continue;
      }

      if (!/^https?:$/.test(target.protocol)) continue;
      if (sameOrigin && target.origin !== start.origin) continue;
      if (DESTRUCTIVE.test(target.pathname)) {
        recordSurface({ page: from.id, kind: "link", name: label, href: target.pathname });
        continue;
      }
      if (pageKey(target.toString()) === pageKey(snapshot.url)) continue;

      const to = stateFor(target.toString(), states);
      recordSurface({
        page: from.id,
        kind: "link",
        name: label,
        target: to.id,
        href: target.pathname,
      });

      if (linkTargets.has(to.id)) {
        enqueue(target.toString(), next.depth + 1);
        continue;
      }
      linkTargets.add(to.id);

      const route = routeTemplate(target);
      const name = uniqueName(`open_${to.id}`, usedNames);
      const params = propertiesFrom(route.params);
      const paramsRequired = route.required;

      proposals.push({
        op: readLinkOp({
          name,
          route: route.route,
          params,
          required: paramsRequired,
          from: from.id,
          to: to.id,
          summary: clampSummary(`Open ${label}.`),
          context: contextOf(node, index, snapshot),
        }),
        source: "dom",
        provenance: `link "${label}" on ${current.pathname}`,
        confidence: "high",
        trigger: { kind: "link", name: label, page: from.id },
        sample_params: Object.keys(route.values).length > 0 ? [route.values] : [{}],
      });

      enqueue(target.toString(), next.depth + 1);
    }

    for (const form of formNodes(snapshot.nodes)) {
      if (proposals.length >= maxOps) break;

      const result = formResult({
        form,
        snapshot,
        index,
        from,
        states,
        usedNames,
        tasks,
      });

      if (result.proposal !== undefined) proposals.push(result.proposal);
      if (result.submitName !== undefined) {
        recordSurface({
          page: from.id,
          kind: "form",
          name: result.submitName,
        });
      }
      if (result.queueUrl !== undefined) {
        try {
          if (new URL(result.queueUrl).origin === start.origin) {
            enqueue(result.queueUrl, next.depth + 1);
          }
        } catch {
          // A malformed action is a task, not a crawl target.
        }
      }
    }

    const forms = formNodes(snapshot.nodes);
    const insideForms = new Set<string>();
    for (const form of forms) {
      for (const child of descendantNodes(form, index)) insideForms.add(child.nodeId);
    }
    for (const node of snapshot.nodes) {
      const label = controlLabel(node);
      if (node.role !== "button" || !node.visible || label.length === 0) continue;
      if (insideForms.has(node.nodeId)) continue;
      // An icon label is not page text, so it is never templated.
      const templated = node.name.length > 0 ? templateName(node.name) : label;
      const landmark = landmarkOf(node, index);
      recordSurface({
        page: from.id,
        kind: "button",
        name: templated,
        ...(node.name.length > 0 && templated !== node.name ? { sample: node.name } : {}),
        ...(landmark !== undefined ? { landmark } : {}),
        ...(isDisabled(node) ? { disabled: true } : {}),
        context: contextOf(node, index, snapshot),
      });
    }
  }

  const queued = new Set(
    queue.map((item) => pageKey(item.url)).filter((key) => !seenPages.has(key)),
  ).size;
  const limit = visited.length >= maxPages ? "max-pages" : "max-ops";

  // A link to a page that only ever rendered as an error page proves nothing;
  // its target state has no marks, so the op would pass on the error page.
  for (const state of [...states.values()]) {
    if (pages.has(state.id) || state.url === undefined || !errorPatterns.has(state.url)) continue;
    states.delete(state.id);
    for (let index = proposals.length - 1; index >= 0; index -= 1) {
      const proposal = proposals[index];
      if (proposal?.op.to.includes(state.id) !== true) continue;
      proposals.splice(index, 1);
      tasks.push({
        id: `task_${tasks.length + 1}`,
        kind: "resolve_route",
        source: "dom",
        op: proposal.op.name,
        message: `${proposal.op.name} leads to ${state.url}, which rendered as an error page; it was not mapped`,
      });
    }
  }

  const collapsed = collapseRecordRoutes({
    states,
    proposals,
    tasks,
    surface,
    apiCalls,
    pages,
    marked,
    reservedNames: options.reserved?.names ?? [],
    reservedTargets: options.reserved?.linkTargets ?? [],
  });

  const known = new Set([...states.values()].map((state) => routeShape(state.url ?? "")));
  const unreached = (options.routes ?? []).filter((route) => !known.has(routeShape(route)));

  return {
    origins: [start.origin],
    states: [...states.values()],
    proposals,
    tasks,
    surface,
    endpoints: clusterEndpoints(apiCalls, start.origin),
    visited,
    pages: [...pages],
    ...(unreached.length > 0 ? { unreached } : {}),
    ...(empty.length > 0 ? { empty } : {}),
    ...(collapsed.length > 0 ? { collapsed } : {}),
    ...(queued > 0 && (visited.length >= maxPages || proposals.length >= maxOps)
      ? { truncated: { limit, value: limit === "max-pages" ? maxPages : maxOps, queued } }
      : {}),
  };
}

/**
 * Sibling record pages fold into one state at this many distinct values. Two
 * could be a pair of hand-made pages; three pages that differ only in one
 * hyphenated path segment are one route showing data.
 */
export const RECORD_ROUTE_MIN = 3;

/**
 * A path segment that names a record rather than a section: words joined by
 * `-`, `_`, `.` or `~` (`concepts-cap-theorem`, `read_the_paper`). A single
 * word (`settings`, `new`, `edit`) is structure and stays its own state.
 * Ids (`123`, `p_101`, UUIDs) are already parametrised by `isIdLike`.
 */
const RECORD_KEY = /^[a-z0-9]+(?:[-_.~][a-z0-9]+)+$/i;

/**
 * Fold per-record states into one parametrised state and one link op.
 *
 * A crawl clicks the records a list happens to show, so `/page/concepts-cap-theorem`
 * and `/page/inbox-read-the-calvin-paper` used to become two states and two
 * `open_page_*` ops named after the data. When at least {@link RECORD_ROUTE_MIN}
 * states share every path segment but one, that segment is not the first
 * (a top-level `/about` is structure), and every differing value is a record
 * key, they become `/page/:slug` and one `open_page` op with a required `slug`
 * parameter, sampled from the records seen. Everything that pointed at the
 * per-record states (ops, the surface, API calls) points at the new state.
 */
function collapseRecordRoutes(input: {
  states: Map<string, StateDef>;
  proposals: OpProposal[];
  tasks: DraftTask[];
  surface: SurfaceAction[];
  apiCalls: ApiCall[];
  pages: Set<string>;
  marked: Map<string, { marks: StateDef["marks"]; visits: number }>;
  reservedNames: string[];
  reservedTargets: string[];
}): CollapsedRoute[] {
  type Member = { state: StateDef; value: string };
  const groups = new Map<string, { position: number; parts: string[]; members: Member[] }>();

  for (const state of input.states.values()) {
    if (state.url === undefined || state.url.includes("?")) continue;
    const parts = state.url.split("/").filter((part) => part.length > 0);
    for (let position = 1; position < parts.length; position += 1) {
      const value = parts[position];
      if (value === undefined || !RECORD_KEY.test(value)) continue;
      const shape = parts.map((part, at) => (at === position ? "*" : part)).join("/");
      const key = `${position}\u0000${shape}`;
      const group = groups.get(key) ?? { position, parts, members: [] };
      group.members.push({ state, value });
      groups.set(key, group);
    }
  }

  const claimed = new Set<string>();
  const results: CollapsedRoute[] = [];
  const rename = new Map<string, string>();
  const removedOps = new Set<string>();

  const ordered = [...groups.values()].sort((a, b) => b.members.length - a.members.length);
  for (const group of ordered) {
    const members = group.members.filter((member) => !claimed.has(member.state.id));
    if (new Set(members.map((member) => member.value)).size < RECORD_ROUTE_MIN) continue;
    for (const member of members) claimed.add(member.state.id);

    const taken = new Set(
      group.parts.filter((part) => part.startsWith(":")).map((part) => part.slice(1)),
    );
    let param = "slug";
    for (let suffix = 2; taken.has(param); suffix += 1) param = `slug_${suffix}`;
    const pattern = `/${group.parts
      .map((part, at) => (at === group.position ? `:${param}` : part))
      .join("/")}`;

    for (const member of members) input.states.delete(member.state.id);
    const base = stateId(pattern);
    let id = base;
    for (let suffix = 2; input.states.has(id); suffix += 1) id = `${base}_${suffix}`;

    // One visit cannot tell the page's heading from the record's name, so the
    // marks are the ones every visited record agreed on, from two visits up.
    let marks: StateDef["marks"] | undefined;
    let visits = 0;
    for (const member of members) {
      const seen = input.marked.get(member.state.id);
      if (seen === undefined) continue;
      visits += seen.visits;
      marks =
        marks === undefined
          ? seen.marks
          : marks.filter((mark) =>
              seen.marks.some((other) => other.role === mark.role && other.name === mark.name),
            );
    }
    const state: StateDef = { id, url: pattern, marks: visits >= 2 ? (marks ?? []) : [] };
    input.states.set(id, state);
    input.marked.set(id, { marks: marks ?? [], visits });
    for (const member of members) rename.set(member.state.id, id);

    results.push({
      state: id,
      pattern,
      param,
      instances: members.map((member) => member.state.id),
    });
  }

  if (results.length === 0) return results;
  const to = (stateId: string): string => rename.get(stateId) ?? stateId;

  // The per-record link ops become one parametrised op per collapsed state.
  type Link = {
    route: string;
    params: JsonSchema;
    required: string[];
    sample: Record<string, unknown>;
    from: string;
    label: string;
    context?: OpContext;
  };
  const names = new Set<string>(input.reservedNames);
  const links = new Map<string, Link[]>();
  const addLink = (target: string, link: Link): void => {
    links.set(to(target), [...(links.get(to(target)) ?? []), link]);
  };
  for (const proposal of input.proposals) {
    const target = proposal.op.to[0];
    const impl = proposal.op.impls[0];
    const isLink =
      proposal.op.effect === "read" &&
      proposal.op.to.length === 1 &&
      target !== undefined &&
      rename.has(target) &&
      proposal.op.impls.length === 1 &&
      impl?.tier === "url";
    if (!isLink) {
      names.add(proposal.op.name);
      continue;
    }
    removedOps.add(proposal.op.name);
    addLink(target, {
      route: impl.route,
      params: proposal.op.params,
      required: (proposal.op.params.required as string[] | undefined) ?? [],
      sample: proposal.sample_params?.[0] ?? {},
      from: proposal.op.from[0] ?? target,
      label: proposal.trigger?.name ?? proposal.op.summary,
      ...(proposal.op.context !== undefined ? { context: proposal.op.context } : {}),
    });
  }
  const proposed = new Set(links.keys());
  // A map update reserves the per-record targets an older map opens, so the
  // crawl proposed no op for them; the links it saw still say where they go.
  for (const action of input.surface) {
    if (action.kind !== "link" || action.target === undefined || action.href === undefined) {
      continue;
    }
    if (!rename.has(action.target) || proposed.has(to(action.target))) continue;
    const route = routeTemplate(new URL(action.href, "http://portolan.local"));
    addLink(action.target, {
      route: route.route,
      params: propertiesFrom(route.params),
      required: route.required,
      sample: route.values,
      from: action.page,
      label: action.name,
    });
  }

  const kept = input.proposals.filter((proposal) => !removedOps.has(proposal.op.name));
  for (const result of results) {
    const members = links.get(result.state) ?? [];
    const first = members[0];
    if (first === undefined || input.reservedTargets.includes(result.state)) continue;

    const position = result.pattern
      .split("/")
      .filter((part) => part.length > 0)
      .indexOf(`:${result.param}`);
    const valueAt = (route: string): string | undefined =>
      (route.split("?")[0] ?? "").split("/").filter((part) => part.length > 0)[position];
    const [path = "", query] = first.route.split("?");
    const segments = path.split("/").filter((part) => part.length > 0);
    segments[position] = `{${result.param}}`;
    const route = `/${segments.join("/")}${query !== undefined ? `?${query}` : ""}`;

    const properties = {
      ...((first.params.properties as Record<string, JsonSchema> | undefined) ?? {}),
      [result.param]: { type: "string" } as JsonSchema,
    };
    const required = [...new Set([...first.required, result.param])];
    const samples = new Map<string, Record<string, unknown>>();
    for (const member of members) {
      const value = valueAt(member.route);
      if (value === undefined) continue;
      const sample = { ...member.sample, [result.param]: value };
      samples.set(JSON.stringify(sample), sample);
    }

    // The record's name is data: keep where the link sits, not what it says.
    const { control: _control, subject: _subject, ...context } = first.context ?? {};
    const name = uniqueName(`open_${result.state}`, names);
    result.op = name;
    kept.push({
      op: readLinkOp({
        name,
        route,
        params: { type: "object", properties },
        required,
        from: to(first.from),
        to: result.state,
        summary: clampSummary(`Open ${result.pattern} for a given ${result.param}.`),
        ...(Object.keys(context).length > 0 ? { context } : {}),
      }),
      source: "dom",
      provenance: `${members.length} link${members.length === 1 ? "" : "s"} to ${result.pattern} (${result.instances.length} records seen)`,
      confidence: "high",
      trigger: { kind: "link", name: first.label, page: to(first.from) },
      sample_params: [...samples.values()],
    });
  }

  // Ops on a record page now start on the collapsed state; the same form on
  // every record page is one op.
  const seenOps = new Set<string>();
  const proposals: OpProposal[] = [];
  for (const proposal of kept) {
    proposal.op.from = [...new Set(proposal.op.from.map(to))];
    proposal.op.to = [...new Set(proposal.op.to.map(to))];
    if (proposal.trigger !== undefined) proposal.trigger.page = to(proposal.trigger.page);
    const key = JSON.stringify([
      proposal.op.from,
      proposal.op.to,
      proposal.op.effect,
      proposal.op.impls,
    ]);
    if (seenOps.has(key)) {
      removedOps.add(proposal.op.name);
      continue;
    }
    seenOps.add(key);
    proposals.push(proposal);
  }
  input.proposals.splice(0, input.proposals.length, ...proposals);

  const tasks = input.tasks.filter((task) => task.op === undefined || !removedOps.has(task.op));
  input.tasks.splice(0, input.tasks.length, ...tasks);

  // The surface: one control per collapsed page, enabled if any record enabled it.
  const surfaceSeen = new Map<string, SurfaceAction>();
  const surface: SurfaceAction[] = [];
  for (const action of input.surface) {
    action.page = to(action.page);
    if (action.target !== undefined) action.target = to(action.target);
    const key =
      action.kind === "link" && action.target !== undefined
        ? `link\u0000${action.target}`
        : `${action.page}\u0000${action.kind}\u0000${action.name.toLowerCase()}\u0000${action.context?.section ?? ""}`;
    const seen = surfaceSeen.get(key);
    if (seen !== undefined) {
      if (seen.disabled === true && action.disabled !== true) delete seen.disabled;
      continue;
    }
    surfaceSeen.set(key, action);
    surface.push(action);
  }
  input.surface.splice(0, input.surface.length, ...surface);

  for (const call of input.apiCalls) call.page = to(call.page);
  for (const page of [...input.pages]) {
    if (!rename.has(page)) continue;
    input.pages.delete(page);
    input.pages.add(to(page));
  }

  return results;
}

function formResult(input: {
  form: SemanticNode;
  snapshot: Snapshot;
  index: NodeIndex;
  from: StateDef;
  states: Map<string, StateDef>;
  usedNames: Set<string>;
  tasks: DraftTask[];
}): { proposal?: OpProposal; queueUrl?: string; submitName?: string } {
  const descendants = descendantNodes(input.form, input.index);
  const controls = descendants.filter(
    (node) => node.visible && INPUT_ROLES.has(node.role) && node.role !== "listbox",
  );
  if (controls.length === 0) return {};

  const buttons = descendants.filter((node) => node.visible && node.role === "button");
  const submit =
    buttons.find((node) => SUBMIT_VERBS.test(node.name)) ??
    buttons.find((node) => node.name.length > 0) ??
    buttons[0];

  if (submit === undefined) {
    input.tasks.push({
      id: `task_${input.tasks.length + 1}`,
      kind: "add_locators",
      source: "dom",
      message: `form at ${new URL(input.snapshot.url).pathname} has no submit button; record one run with open_url to name it`,
    });
    return {};
  }

  // Only an explicit GET is a read. A form with no method is usually a
  // client-side submit (login, sign up); treating that as a read would tell an
  // agent a mutation is safe.
  const method = input.form.attributes?.["method"]?.toUpperCase();
  const isRead = method === "GET";
  const action = resolveAction(input.form.attributes?.["action"], input.snapshot.url);
  const fields = controls.map((control, position) => fieldOf(control, position, input.index));
  const names = new Set<string>();
  for (const field of fields) field.name = uniqueName(field.name, names);

  const first = fields[0];
  // `Send 3` names the same form as `Send 4`: the data is not the op.
  const label = stableLabel(submit.name);
  const base = slug(label.length > 0 ? label : (input.form.name ?? "submit"));
  const name = uniqueName(
    GENERIC_SUBMITS.has(base) && first !== undefined ? `${base}_${first.name}` : base,
    input.usedNames,
  );

  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  const steps: UiStep[] = [];
  const sample: Record<string, unknown> = {};

  for (const field of fields) {
    properties[field.name] = { type: field.type };
    if (field.type !== "boolean") required.push(field.name);

    if (field.role === "checkbox" || field.role === "radio" || field.role === "switch") {
      steps.push({ do: "check", target: field.locator });
      continue;
    }

    steps.push({
      do: field.role === "combobox" || field.role === "listbox" ? "select" : "fill",
      target: field.locator,
      value: `{${field.name}}`,
    });

    if (field.sample !== undefined) sample[field.name] = field.sample;
  }

  steps.push({ do: "click", target: locatorOf(submit, input.index) });

  const params: JsonSchema = {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };

  // A GET action names the page it navigates to; a POST action is an endpoint,
  // not a state, and its redirect is only observable by running the write.
  const target =
    isRead && action !== undefined ? stateFor(action.toString(), input.states) : input.from;

  const effect: Effect = isRead ? "read" : "write";
  const impls: OpDef["impls"] = [];

  if (isRead && action !== undefined) {
    const route = routeTemplate(
      action,
      fields.map((field) => field.name),
    );
    impls.push({
      tier: "url",
      route: route.route,
      extract: { kind: "none" as const },
    });
  }

  impls.push({
    tier: "ui",
    steps,
    extract: { kind: "none" as const },
  });

  const proposal: OpProposal = {
    op: {
      name,
      version: 1,
      summary: clampSummary(`${isRead ? "Read" : "Submit"} the "${formLabel(input.form)}" form.`),
      context: {
        ...contextOf(input.form, input.index, input.snapshot, submit.name),
        section: clip(`form "${formLabel(input.form)}"`),
      },
      params,
      returns: { type: "object" },
      from: [input.from.id],
      to: [target.id],
      post: [],
      effect,
      impls,
      status: "degraded",
    },
    source: "dom",
    provenance: `form "${formLabel(input.form)}" on ${new URL(input.snapshot.url).pathname}`,
    confidence: isRead ? "high" : "medium",
    trigger: {
      kind: "form",
      name: submit.name.length > 0 ? submit.name : formLabel(input.form),
      page: input.from.id,
    },
    ...(Object.keys(sample).length > 0 ? { sample_params: [sample] } : {}),
    ...(effect === "write"
      ? {
          notes: [
            "A form submit is a write. Record one run to verify it; lift it to http only with an outcome check.",
          ],
        }
      : {}),
  };

  if (required.length > 0 && Object.keys(sample).length < required.length) {
    input.tasks.push({
      id: `task_${input.tasks.length + 1}`,
      kind: "add_params",
      source: "dom",
      op: name,
      message: `add three parameter sets for ${name} (${required.join(", ")}) before verification`,
    });
  }

  return {
    proposal,
    submitName: submit.name.length > 0 ? submit.name : formLabel(input.form),
    ...(isRead && action !== undefined ? { queueUrl: action.toString() } : {}),
  };
}

function readLinkOp(input: {
  name: string;
  route: string;
  params: JsonSchema;
  required: string[];
  from: string;
  to: string;
  summary: string;
  context?: OpContext;
}): OpDef {
  return {
    name: input.name,
    version: 1,
    summary: input.summary,
    ...(input.context !== undefined ? { context: input.context } : {}),
    params: {
      ...input.params,
      required: input.required,
      additionalProperties: false,
    },
    returns: { type: "object" },
    from: [input.from],
    to: [input.to],
    post: [],
    effect: "read",
    impls: [
      {
        tier: "url",
        route: input.route,
        extract: { kind: "none" },
      },
    ],
    status: "degraded",
  };
}

function fieldOf(
  node: SemanticNode,
  position: number,
  index: NodeIndex,
): {
  name: string;
  type: "string" | "number" | "integer" | "boolean";
  role: string;
  locator: Locator;
  sample?: unknown;
} {
  const raw =
    node.attributes?.["name"] ??
    node.test_id ??
    (node.name.length > 0 ? node.name : `${node.role}_${position}`);
  const name = slug(raw, `field_${position}`);
  const type = inputType(node);
  const value = node.attributes?.["value"] ?? node.properties["value"];

  return {
    name,
    type,
    role: node.role,
    locator: locatorOf(node, index),
    ...(typeof value === "string" && value.length > 0 ? { sample: value } : {}),
  };
}

function inputType(node: SemanticNode): "string" | "number" | "integer" | "boolean" {
  const type = node.attributes?.["type"]?.toLowerCase();
  if (type === "checkbox" || type === "radio") return "boolean";
  if (type === "number" || type === "range") return "number";
  return "string";
}

function locatorOf(node: SemanticNode, index: NodeIndex): Locator {
  const ordinal = index.ordinals.get(node.nodeId) ?? 0;

  if (node.test_id !== undefined) return { test_id: node.test_id };
  return {
    role: node.role,
    ...(node.name.length > 0
      ? { name: node.name }
      : node.icon !== undefined
        ? { icon: node.icon }
        : {}),
    ordinal,
  };
}

function formNodes(nodes: SemanticNode[]): SemanticNode[] {
  return nodes.filter((node) => node.visible && (node.role === "form" || node.role === "search"));
}

function descendantNodes(node: SemanticNode, index: NodeIndex): SemanticNode[] {
  const result: SemanticNode[] = [];
  const queue = [...node.childIds];

  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) continue;
    const child = index.byId.get(id);
    if (child === undefined) continue;
    result.push(child);
    queue.push(...child.childIds);
  }

  return result;
}

function indexNodes(nodes: SemanticNode[]): NodeIndex {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const parents = new Map<string, string>();
  for (const node of nodes) {
    for (const child of node.childIds) parents.set(child, node.nodeId);
  }
  const ordinals = new Map<string, number>();
  const seen = new Map<string, number>();

  for (const node of nodes) {
    if (!node.visible) continue;
    // Same grouping as refs and the runtime: an icon-only control counts among its icon.
    const key = `${node.role}\u0000${controlLabel(node)}`;
    const ordinal = seen.get(key) ?? 0;
    ordinals.set(node.nodeId, ordinal);
    seen.set(key, ordinal + 1);
  }

  return { byId, parents, ordinals };
}

const SECTION_ROLES = new Set([
  "dialog",
  "alertdialog",
  "form",
  "region",
  "group",
  "article",
  "tabpanel",
  "table",
  "grid",
  "list",
  "complementary",
]);
const SUBJECT_ROLES = new Set(["row", "listitem", "article", "treeitem"]);

/**
 * Where a control is and what it acts on, from the page's own structure.
 *
 * Two "Delete" buttons are the same op until you know one is in the "Danger
 * zone" panel and the other is on the row for "ci-prod". This reads that from
 * the nearest named dialog, form, panel or table, and from the row or card the
 * control sits in.
 */
function contextOf(
  node: SemanticNode,
  index: NodeIndex,
  snapshot: Snapshot,
  control = controlLabel(node),
): OpContext {
  const context: OpContext = {};
  const page = pageHeading(snapshot);
  if (page !== undefined) context.page = page;
  if (control.length > 0) context.control = clip(control);

  let current = index.parents.get(node.nodeId);
  for (let depth = 0; current !== undefined && depth < 50; depth += 1) {
    const ancestor = index.byId.get(current);
    if (ancestor !== undefined && ancestor.name.length > 0) {
      if (context.subject === undefined && SUBJECT_ROLES.has(ancestor.role)) {
        context.subject = clip(ancestor.name, 80);
      } else if (context.section === undefined && SECTION_ROLES.has(ancestor.role)) {
        context.section = clip(`${ancestor.role} "${ancestor.name}"`);
      }
    }
    if (context.section !== undefined && context.subject !== undefined) break;
    current = index.parents.get(current);
  }

  return context;
}

function pageHeading(snapshot: Snapshot): string | undefined {
  const headings = snapshot.nodes.filter(
    (node) => node.visible && node.role === "heading" && node.name.length > 0,
  );
  const top = headings.find((node) => node.properties.level === 1) ?? headings[0];
  const title = snapshot.title.trim();
  return top !== undefined ? clip(top.name) : title.length > 0 ? clip(title) : undefined;
}

function clip(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`;
}

function landmarkOf(node: SemanticNode, index: NodeIndex): string | undefined {
  let current = index.parents.get(node.nodeId);
  for (let depth = 0; current !== undefined && depth < 50; depth += 1) {
    const role = index.byId.get(current)?.role;
    if (role !== undefined && LANDMARKS.has(role)) return role;
    current = index.parents.get(current);
  }
  return undefined;
}

/**
 * What proves a page is this state: its main heading, or failing that a named
 * landmark. Every later visit of the same state keeps only the marks it also
 * shows, so a heading that names the record ("Title 4") is dropped. A URL
 * template with parameters (`/titles/:id`) gets marks only once two visits
 * agree: one visit cannot tell the page's heading from the record's name.
 */
function markState(
  state: StateDef,
  snapshot: Snapshot,
  marked: Map<string, { marks: StateDef["marks"]; visits: number }>,
): void {
  const shown = (role: string, name: string) =>
    snapshot.nodes.some((node) => node.visible && node.role === role && node.name === name);

  const seen = marked.get(state.id);
  const marks =
    seen === undefined
      ? pageMarks(snapshot)
      : seen.marks.filter(
          (mark) =>
            mark.role !== undefined && mark.name !== undefined && shown(mark.role, mark.name),
        );
  const visits = (seen?.visits ?? 0) + 1;
  marked.set(state.id, { marks, visits });

  const parameterized = state.url?.includes(":") === true;
  state.marks = parameterized && visits < 2 ? [] : marks;
}

function pageMarks(snapshot: Snapshot): StateDef["marks"] {
  const headings = snapshot.nodes.filter(
    (node) => node.visible && node.role === "heading" && node.name.trim().length > 0,
  );
  const top = headings.find((node) => node.properties.level === 1) ?? headings[0];
  if (top !== undefined) return [{ role: "heading", name: top.name }];
  const landmark = snapshot.nodes.find(
    (node) => node.visible && LANDMARKS.has(node.role) && node.name.trim().length > 0,
  );
  return landmark === undefined ? [] : [{ role: landmark.role, name: landmark.name }];
}

/** A heading that is an error message as a whole, not one that mentions a code. */
const ERROR_HEADING =
  /^\s*(?:(?:error\s*)?(?:400|401|403|404|410|500|502|503)\b\s*[-:|.\u2013\u2014]?\s*)?(?:page not found|not found|something went wrong|an error (?:has )?occurred|access denied|forbidden|unauthori[sz]ed|(?:this )?page (?:does not|doesn't|could not be found|cannot be found)(?: exist)?|oops\b.*)?[.!]*\s*$/i;

/** The main heading of a page that is an error page, or undefined. */
function errorPage(snapshot: Snapshot): string | undefined {
  const headings = snapshot.nodes.filter(
    (node) => node.visible && node.role === "heading" && node.name.trim().length > 0,
  );
  const top = headings.find((node) => node.properties.level === 1) ?? headings[0];
  const text = top?.name.replace(/\s+/g, " ").trim();
  // An empty match ("") is not an error page; the pattern makes every part optional.
  return text !== undefined && /[a-z0-9]/i.test(text) && ERROR_HEADING.test(text)
    ? text
    : undefined;
}

function stateFor(url: string, states: Map<string, StateDef>): StateDef {
  const parsed = new URL(url);
  const pattern = pathPattern(parsed.pathname);

  for (const state of states.values()) {
    if (state.url === pattern) return state;
  }

  const base = stateId(pattern);
  let id = base;
  let suffix = 2;
  while (states.has(id)) {
    id = `${base}_${suffix}`;
    suffix += 1;
  }

  const state: StateDef = { id, url: pattern, marks: [] };
  states.set(id, state);
  return state;
}

function stateId(pattern: string): string {
  const parts = pattern.split("/").filter((part) => part.length > 0 && !part.startsWith(":"));
  const id = parts
    .map((part) => slug(part, ""))
    .filter((part) => part.length > 0)
    .join("_");
  return id.length > 0 ? id : "home";
}

function pathPattern(pathname: string): string {
  const segments = pathname.split("/").filter((part) => part.length > 0);
  let idCount = 0;

  const rendered = segments.map((segment) => {
    if (!isIdLike(segment)) return segment;
    idCount += 1;
    return idCount === 1 ? ":id" : `:id_${idCount}`;
  });

  return rendered.length === 0 ? "/" : `/${rendered.join("/")}`;
}

function routeTemplate(
  url: URL,
  extraQueryNames: string[] = [],
): {
  route: string;
  params: Record<string, JsonSchema>;
  required: string[];
  values: Record<string, unknown>;
} {
  const params: Record<string, JsonSchema> = {};
  const required: string[] = [];
  const values: Record<string, unknown> = {};
  let idCount = 0;

  const segments = url.pathname.split("/").filter((part) => part.length > 0);
  const path =
    segments.length === 0
      ? "/"
      : `/${segments
          .map((segment) => {
            if (!isIdLike(segment)) return segment;
            idCount += 1;
            const name = idCount === 1 ? "id" : `id_${idCount}`;
            params[name] = { type: "string" };
            required.push(name);
            values[name] = segment;
            return `{${name}}`;
          })
          .join("/")}`;

  const query = new URLSearchParams(url.search);
  for (const [key, value] of query) {
    const name = slug(key, "query");
    if (params[name] !== undefined) continue;
    params[name] = { type: "string" };
    required.push(name);
    values[name] = value;
    query.set(key, `{${name}}`);
  }

  for (const name of extraQueryNames) {
    if (params[name] !== undefined) continue;
    params[name] = { type: "string" };
    required.push(name);
    query.append(name, `{${name}}`);
  }

  const search = [...query]
    .map(([key, value]) => `${key}=${value.startsWith("{") ? value : encodeURIComponent(value)}`)
    .join("&");

  return {
    route: `${path}${search.length > 0 ? `?${search}` : ""}`,
    params,
    required,
    values,
  };
}

function propertiesFrom(params: Record<string, JsonSchema>): JsonSchema {
  return { type: "object", properties: params };
}

function pageKey(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname.replace(/\/+$/, "") || "/";
  } catch {
    return url;
  }
}

function linkHref(node: SemanticNode): string | undefined {
  const href = node.attributes?.["href"] ?? node.properties["url"] ?? node.properties["href"];
  return typeof href === "string" && href.length > 0 ? href : undefined;
}

/**
 * A link we can crawl or map.
 *
 * Bare domains (`linkedin.com/in/ada`) are relative paths to the browser, so
 * they would otherwise become a fake route under the current page. External
 * origins are still skipped later; this only removes links that are not a web
 * page at all.
 */
function isFollowable(href: string): boolean {
  const value = href.trim();
  if (value.length === 0) return false;
  if (value.startsWith("#")) return false;
  if (/^(mailto|tel|javascript|data):/i.test(value)) return false;
  if (/^[a-z0-9.-]+\.[a-z]{2,}([/?#]|$)/i.test(value) && !/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return false;
  }
  if (/\.(pdf|docx?|xlsx?|pptx?|zip|png|jpe?g|gif|svg|webp|mp4|mp3)([?#]|$)/i.test(value)) {
    return false;
  }
  return true;
}

function resolveAction(action: string | undefined, base: string): URL | undefined {
  if (action === undefined || action.length === 0) return undefined;
  try {
    return new URL(action, base);
  } catch {
    return undefined;
  }
}

function clampSummary(text: string): string {
  return text.length <= 200 ? text : `${text.slice(0, 197)}...`;
}

function formLabel(form: SemanticNode): string {
  if (form.name.length > 0) return form.name;
  const label =
    form.attributes?.["aria-label"] ?? form.attributes?.["name"] ?? form.attributes?.["id"];
  return label !== undefined && label.length > 0 ? label : "unnamed";
}

function isDisabled(node: SemanticNode): boolean {
  return node.properties.disabled === true;
}

import type { Bounds, SemanticNode, Snapshot } from "./engine.js";
import type { RefMap } from "./refs.js";

export type Affordance = {
  /** Document-scoped handle, when a ref map was supplied. */
  ref?: string;
  /** CDP backend node id; stable within one document. */
  backendNodeId: number;
  role: string;
  name: string;
  /** What its icon says it is, when it has no name. A guess; see `iconName`. */
  icon?: string;
  /** Read from the DOM because the accessibility tree hid it; role and name are inferred. */
  dom?: true;
  /** Zero-based position among affordances with the same role and name. */
  ordinal: number;
  /** Nearest named ancestor or landmark, for disambiguation. */
  ctx?: string;
  bounds: Bounds;
  properties: Record<string, string | number | boolean>;
  /** Ranking weight; higher is more useful to an agent. */
  score: number;
};

export type RankOptions = {
  /** Maximum number of affordances. Default 60. */
  limit?: number;
  /** Attach a ref from this document's map. */
  refs?: RefMap;
};

export type RankedAffordances = {
  affordances: Affordance[];
  omitted: number;
};

export type RenderOptions = {
  /** Estimated token budget. Default 800. */
  tokenBudget?: number;
};

export type RenderedAffordances = {
  text: string;
  tokens: number;
  included: number;
  omitted: number;
};

/** Roles an agent can act on. Structure roles are not affordances. */
const ACTIONABLE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "treeitem",
  "gridcell",
]);

const ROLE_WEIGHT: Record<string, number> = {
  button: 10,
  link: 9,
  textbox: 9,
  searchbox: 9,
  combobox: 8,
  checkbox: 8,
  radio: 8,
  switch: 8,
  spinbutton: 8,
  slider: 7,
  tab: 7,
  menuitem: 7,
  option: 6,
  treeitem: 6,
  gridcell: 5,
};

const LANDMARK_ROLES = new Set([
  "main",
  "form",
  "region",
  "dialog",
  "navigation",
  "table",
  "article",
  "list",
  "listitem",
  "tabpanel",
  "search",
  "complementary",
  "banner",
  "contentinfo",
]);

/** Their names are page titles or nothing useful as context. */
const STRUCTURAL_ROLES = new Set(["RootWebArea", "WebArea", "document", "generic"]);

/**
 * Filter, rank, and cap the actionable nodes in a semantic capture.
 *
 * Ranking is deliberately simple and deterministic: role weight, then a
 * name, then context, then document order. The point is a stable short list,
 * not a model's opinion.
 */
export function rankAffordances(
  nodes: SemanticNode[],
  options: RankOptions = {},
): RankedAffordances {
  const limit = options.limit ?? 100;
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const parents = buildParents(nodes);
  const order = new Map(nodes.map((node, index) => [node.nodeId, index]));

  const candidates: Array<{ affordance: Affordance; index: number }> = [];

  for (const node of nodes) {
    if (!isActionable(node)) continue;

    const ctx = contextFor(node, byId, parents);
    const affordance: Affordance = {
      backendNodeId: node.backendNodeId as number,
      role: node.role,
      name: node.name,
      ordinal: 0,
      bounds: node.bounds as Bounds,
      properties: node.properties,
      score: weightOf(node, ctx),
    };

    if (ctx !== undefined) affordance.ctx = ctx;
    if (node.name.length === 0 && node.icon !== undefined) affordance.icon = node.icon;
    if (node.dom === true) affordance.dom = true;

    const ref = options.refs?.byNode.get(node.nodeId)?.ref;
    if (ref !== undefined) affordance.ref = ref;

    candidates.push({ affordance, index: order.get(node.nodeId) ?? 0 });
  }

  candidates.sort((a, b) => b.affordance.score - a.affordance.score || a.index - b.index);

  const selected = candidates.slice(0, limit).map((candidate) => candidate.affordance);

  // Duplicate names are common (six "Add application" buttons, several
  // "Continue" links). An ordinal lets a caller name the one it means.
  const seen = new Map<string, number>();
  for (const affordance of selected) {
    const key = `${affordance.role}\u0000${affordance.name}\u0000${affordance.icon ?? ""}`;
    const ordinal = seen.get(key) ?? 0;
    affordance.ordinal = ordinal;
    seen.set(key, ordinal + 1);
  }

  return {
    affordances: selected,
    omitted: candidates.length - selected.length,
  };
}

/**
 * Render affordances as compact lines under a token budget.
 *
 * The estimate is four characters per token, which is good enough for a
 * budget check and avoids a tokenizer in the hot path. Refs are not in the
 * text yet; T2.12 adds them.
 */
export function renderAffordances(
  affordances: Affordance[],
  options: RenderOptions = {},
): RenderedAffordances {
  // Accuracy first: render every ranked affordance unless the caller asks
  // for a cap. A silent 800-token cut can drop the one element a task needs.
  const budget = options.tokenBudget ?? Number.POSITIVE_INFINITY;
  const lines: string[] = [];
  let tokens = 0;

  for (const affordance of affordances) {
    const line = formatAffordance(affordance);
    const cost = estimateTokens(line);

    if (lines.length > 0 && tokens + cost > budget) break;

    lines.push(line);
    tokens += cost;
  }

  return {
    text: lines.join("\n"),
    tokens,
    included: lines.length,
    omitted: affordances.length - lines.length,
  };
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** True for a role an agent can act on: a button, link, field, option and the like. */
export function isActionableRole(role: string): boolean {
  return ACTIONABLE_ROLES.has(role);
}

function isActionable(node: SemanticNode): boolean {
  return (
    node.visible &&
    node.backendNodeId !== undefined &&
    node.bounds !== undefined &&
    ACTIONABLE_ROLES.has(node.role)
  );
}

function buildParents(nodes: SemanticNode[]): Map<string, string> {
  const parents = new Map<string, string>();

  for (const node of nodes) {
    for (const childId of node.childIds) {
      parents.set(childId, node.nodeId);
    }
  }

  return parents;
}

function contextFor(
  node: SemanticNode,
  byId: Map<string, SemanticNode>,
  parents: Map<string, string>,
): string | undefined {
  let current = parents.get(node.nodeId);
  let depth = 0;
  let landmark: string | undefined;

  while (current !== undefined && depth < 8) {
    const ancestor = byId.get(current);
    if (ancestor === undefined) break;

    if (ancestor.name.length > 0 && !STRUCTURAL_ROLES.has(ancestor.role)) {
      return `${ancestor.role} ${JSON.stringify(ancestor.name)}`;
    }

    if (landmark === undefined && LANDMARK_ROLES.has(ancestor.role)) {
      landmark = ancestor.role;
    }

    current = parents.get(current);
    depth += 1;
  }

  return landmark;
}

/**
 * A form's own submit outranks a same-named button elsewhere on the page.
 *
 * The careerkor run ranked the header "Sign In" button above the sign-in
 * form's "Login" submit; acting on the wrong one re-navigated instead of
 * submitting. When a submit-verb button sits inside a form or search
 * landmark, it is the form's primary action, so it ranks as one.
 */
const SUBMIT_VERBS =
  /^(log ?in|sign ?in|signin|submit|save|continue|create|search|checkout|apply|send|next|done)[!.,]?$/i;

function weightOf(node: SemanticNode, ctx: string | undefined): number {
  let weight = ROLE_WEIGHT[node.role] ?? 1;
  if (node.name.length > 0) weight += 3;
  else if (node.icon !== undefined) weight += 2;
  if (ctx !== undefined) weight += 1;
  if (
    node.role === "button" &&
    ctx !== undefined &&
    /\bform\b|^search\b/.test(ctx) &&
    SUBMIT_VERBS.test(node.name)
  ) {
    weight += 3;
  }
  return weight;
}

function formatAffordance(affordance: Affordance): string {
  const ref = affordance.ref !== undefined ? `${affordance.ref} ` : "";
  const name =
    affordance.name.length > 0
      ? JSON.stringify(affordance.name)
      : affordance.icon !== undefined
        ? `[icon: ${affordance.icon}]`
        : "(unnamed)";
  const ordinal = affordance.ordinal > 0 ? ` #${affordance.ordinal + 1}` : "";
  const ctx = affordance.ctx !== undefined ? ` in ${affordance.ctx}` : "";
  const dom = affordance.dom === true ? " [dom]" : "";
  return `${ref}${affordance.role} ${name}${ordinal}${ctx}${dom}`;
}

export type PageContent = {
  /** Images with a text alternative, in page order. */
  images: string[];
  /** Images large enough to matter that have no text alternative. */
  unlabeled_images: number;
  /** Visible `<canvas>` elements, usually charts. */
  canvas: number;
  /** Visible chart-sized `<svg>` drawings with no text, usually charts. */
  svg: number;
};

/** An unlabeled image this size or smaller on both sides is an icon or a spacer. */
const MIN_IMAGE_PX = 32;
const MAX_IMAGES = 8;

/**
 * What the page shows that is not a control or text: images and charts.
 *
 * An agent reading only the affordances cannot tell a dashboard of charts
 * from an empty page. This names the images that have text and counts the
 * ones that do not, so the agent knows when a screenshot would tell it more.
 */
export function pageContent(snapshot: Pick<Snapshot, "nodes" | "canvas" | "svg">): PageContent {
  const images: string[] = [];
  let unlabeled = 0;

  for (const node of snapshot.nodes) {
    if (!node.visible || (node.role !== "image" && node.role !== "img")) continue;
    const name = node.name.replace(/\s+/g, " ").trim();
    if (name.length === 0) {
      // A small unlabeled image is an icon or a spacer, not worth a screenshot.
      const bounds = node.bounds;
      if (bounds !== undefined && bounds.width <= MIN_IMAGE_PX && bounds.height <= MIN_IMAGE_PX) {
        continue;
      }
      unlabeled += 1;
    } else if (!images.includes(name)) {
      images.push(name.length > 80 ? `${name.slice(0, 77)}...` : name);
    }
  }

  return {
    images,
    unlabeled_images: unlabeled,
    canvas: snapshot.canvas ?? 0,
    svg: snapshot.svg ?? 0,
  };
}

/**
 * One line for `view`, or undefined when the page has no images or charts.
 * `maxChars` keeps it inside a token budget; names are dropped before counts.
 */
export function renderPageContent(content: PageContent, maxChars = 400): string | undefined {
  const unseen = content.unlabeled_images + content.canvas + content.svg;
  if (content.images.length === 0 && unseen === 0) return undefined;
  const hint = unseen > 0 ? " - call screenshot to see them" : "";

  const line = (names: string[]): string => {
    const hidden = content.images.length - names.length;
    const counts = [
      hidden > 0 ? `${hidden} more named` : undefined,
      content.unlabeled_images > 0 ? `${content.unlabeled_images} without text` : undefined,
      content.canvas > 0 ? `${content.canvas} canvas` : undefined,
      content.svg > 0 ? `${content.svg} svg drawing${content.svg === 1 ? "" : "s"}` : undefined,
    ].filter((part) => part !== undefined);
    const parts = [names.map((name) => JSON.stringify(name)).join(", "), counts.join(", ")];
    return `images: ${parts.filter((part) => part.length > 0).join("; ")}${hint}`;
  };

  let names = content.images.slice(0, MAX_IMAGES);
  let text = line(names);
  while (text.length > maxChars && names.length > 0) {
    names = names.slice(0, -1);
    text = line(names);
  }
  return text;
}

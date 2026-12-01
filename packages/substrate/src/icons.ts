import type { SemanticNode } from "./engine.js";

/**
 * One document of a DOMSnapshot, reduced to what icon naming needs.
 *
 * Indices are the snapshot's own node indices; `children` is built from
 * `parentIndex`. Text nodes carry their text in `value`.
 */
export type DomTree = {
  nodeName: string[];
  value: Array<string | undefined>;
  attributes: Array<Record<string, string> | undefined>;
  children: number[][];
};

/** Roles whose empty name is worth an icon hint: things a person clicks. */
export const ICON_ROLES = new Set(["button", "link", "menuitem", "tab"]);

/** How far below the control to look, and how many nodes at most. */
const MAX_DEPTH = 6;
const MAX_NODES = 60;

/**
 * Class prefixes of common icon sets. The rest of the token is the icon.
 * `fa` covers Font Awesome's `fa-trash`; its style and size tokens are in
 * NOT_ICONS.
 */
const ICON_CLASS =
  /^(?:lucide|fa|bi|mdi|ri|ti|tabler-icon|ph|octicon|glyphicon|icon|feather|heroicon)-(.+)$/;

/** Tokens an icon-set prefix also uses for size, style and animation. */
const NOT_ICONS = new Set([
  "solid",
  "regular",
  "light",
  "thin",
  "duotone",
  "brands",
  "sharp",
  "fw",
  "lg",
  "sm",
  "xs",
  "xl",
  "spin",
  "pulse",
  "border",
  "inverse",
  "stack",
  "li",
  "ul",
  "flip-horizontal",
  "flip-vertical",
  "button",
  "btn",
  "only",
  "wrapper",
  "container",
]);

const MATERIAL = /^material-(?:icons|symbols)(?:-[a-z]+)?$/;

/**
 * A name for an icon-only control, read from the icon inside it.
 *
 * Chrome drops `aria-hidden` icons from the accessibility tree, so a button
 * that is only a trash can has no name at all. The DOM still says what it is:
 * an SVG `<title>`, a sprite `<use href="#icon-trash">`, an icon class such as
 * `lucide-trash-2`, a ligature (`<span class="material-icons">delete</span>`),
 * or an image file. The first of those that survives cleanup wins.
 *
 * The result is a guess, so it is kept apart from the accessible name: build
 * hashes and variant numbers are removed so the guess is the same on the next
 * deploy, and nothing that looks like an id is used.
 */
export function iconName(tree: DomTree, root: number): string | undefined {
  const order: number[] = [];
  const queue: Array<{ index: number; depth: number }> = [{ index: root, depth: 0 }];

  while (queue.length > 0 && order.length < MAX_NODES) {
    const next = queue.shift();
    if (next === undefined) break;
    order.push(next.index);
    if (next.depth >= MAX_DEPTH) continue;
    for (const child of tree.children[next.index] ?? []) {
      queue.push({ index: child, depth: next.depth + 1 });
    }
  }

  const rules: Array<(index: number) => string | undefined> = [
    (index) => svgTitle(tree, index),
    (index) => labelAttribute(tree, index, index === root),
    (index) => spriteRef(tree, index),
    (index) => iconClass(tree, index),
    (index) => ligature(tree, index),
    (index) => imageFile(tree, index),
  ];

  for (const rule of rules) {
    for (const index of order) {
      const found = rule(index);
      if (found === undefined) continue;
      const clean = humanize(found);
      if (clean !== undefined) return clean;
    }
  }

  return undefined;
}

/**
 * What to call a control: its accessible name, or `[icon: trash]` when it has
 * none and its icon says what it is. Empty when there is neither.
 */
export function controlLabel(node: Pick<SemanticNode, "name" | "icon">): string {
  if (node.name.length > 0) return node.name;
  return node.icon !== undefined ? `[icon: ${node.icon}]` : "";
}

/** True for a label `controlLabel` made from an icon, not from the page's own text. */
export function isIconLabel(label: string): boolean {
  return /^\[icon: .+\]$/.test(label);
}

function svgTitle(tree: DomTree, index: number): string | undefined {
  if (tree.nodeName[index]?.toLowerCase() !== "title") return undefined;
  return textOf(tree, index);
}

/**
 * `aria-label`, `title` and `alt` on something inside the control. Chrome
 * already names the control from these unless they sit in an `aria-hidden`
 * subtree, which is exactly the case that reaches here. The control's own
 * labels already made its name, so only `data-icon` style hints count there.
 */
function labelAttribute(tree: DomTree, index: number, isRoot: boolean): string | undefined {
  const attributes = tree.attributes[index];
  if (attributes === undefined) return undefined;
  const hint = attributes["data-icon"] ?? attributes["data-lucide"];
  if (hint !== undefined) return hint;
  if (isRoot) return undefined;
  return attributes["aria-label"] ?? attributes.title ?? attributes.alt;
}

function spriteRef(tree: DomTree, index: number): string | undefined {
  if (tree.nodeName[index]?.toLowerCase() !== "use") return undefined;
  const attributes = tree.attributes[index];
  const href = attributes?.href ?? attributes?.["xlink:href"];
  if (href === undefined) return undefined;
  const fragment = href.split("#")[1];
  return fragment === undefined || fragment.length === 0 ? undefined : stripPrefix(fragment);
}

function iconClass(tree: DomTree, index: number): string | undefined {
  const classes = tree.attributes[index]?.class;
  if (classes === undefined) return undefined;

  for (const token of classes.split(/\s+/)) {
    const match = ICON_CLASS.exec(token.toLowerCase());
    const icon = match?.[1];
    if (icon === undefined || NOT_ICONS.has(icon) || /^\d+x$/.test(icon)) continue;
    if (/^(pull|rotate|flip|border|size|stack)-/.test(icon)) continue;
    return icon;
  }

  return undefined;
}

function ligature(tree: DomTree, index: number): string | undefined {
  const classes = tree.attributes[index]?.class;
  if (classes === undefined) return undefined;
  if (!classes.split(/\s+/).some((token) => MATERIAL.test(token))) return undefined;
  return textOf(tree, index);
}

function imageFile(tree: DomTree, index: number): string | undefined {
  if (tree.nodeName[index]?.toLowerCase() !== "img") return undefined;
  const src = tree.attributes[index]?.src;
  if (src === undefined || src.startsWith("data:")) return undefined;
  const file = src.split(/[?#]/)[0]?.split("/").pop();
  if (file === undefined) return undefined;
  return file.replace(/\.[a-z0-9]+$/i, "");
}

function textOf(tree: DomTree, index: number): string | undefined {
  const parts: string[] = [];
  for (const child of tree.children[index] ?? []) {
    const value = tree.value[child];
    if (tree.nodeName[child] === "#text" && value !== undefined) parts.push(value);
  }
  const text = parts.join(" ").trim();
  return text.length > 0 ? text : undefined;
}

function stripPrefix(value: string): string {
  return value.replace(/^(?:icon|ic|i|svg|sprite)[-_]/i, "");
}

/**
 * `lucide-trash-2` → "trash", `kebab.3f2a9c1b` → "kebab",
 * `arrow_forward` → "arrow forward". Undefined when nothing word-like is left.
 */
function humanize(raw: string): string | undefined {
  const words = raw
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[\s._\-/]+/)
    .filter((word) => word.length > 0)
    // Build hashes and ids: hex runs, and mixed letter-digit tokens.
    .filter((word) => !/^[0-9a-f]{6,}$/.test(word))
    .filter((word) => !(/\d/.test(word) && /[a-z]/.test(word) && word.length >= 5));

  // Variant suffixes: `trash-2`, `heart-outline`, `star-fill`.
  while (
    words.length > 1 &&
    /^(\d+|outline|outlined|filled|fill|line|solid|o|alt|round|rounded|sharp)$/.test(
      words.at(-1) ?? "",
    )
  ) {
    words.pop();
  }

  const text = words.join(" ").trim();
  if (text.length === 0 || text.length > 40 || /^\d+$/.test(text)) return undefined;
  if (!/[a-z]/.test(text)) return undefined;
  return text;
}

import { describe, expect, it } from "vitest";

import {
  estimateTokens,
  pageContent,
  rankAffordances,
  renderAffordances,
  renderPageContent,
} from "./affordances.js";
import type { Bounds, SemanticNode } from "./engine.js";
import { buildRefMap } from "./refs.js";

function rect(): Bounds {
  return { x: 0, y: 0, width: 10, height: 10 };
}

function node(
  partial: Partial<SemanticNode> & Pick<SemanticNode, "nodeId" | "role">,
): SemanticNode {
  return {
    nodeId: partial.nodeId,
    role: partial.role,
    name: partial.name ?? "",
    ignored: partial.ignored ?? false,
    visible: partial.visible ?? true,
    properties: partial.properties ?? {},
    childIds: partial.childIds ?? [],
    ...(partial.icon !== undefined ? { icon: partial.icon } : {}),
    ...(partial.backendNodeId !== undefined ? { backendNodeId: partial.backendNodeId } : {}),
    ...(partial.bounds !== undefined ? { bounds: partial.bounds } : {}),
  };
}

const NODES: SemanticNode[] = [
  node({ nodeId: "1", role: "RootWebArea", name: "Test", childIds: ["2"] }),
  node({ nodeId: "2", role: "main", childIds: ["3", "6", "7"], bounds: rect() }),
  node({ nodeId: "3", role: "form", childIds: ["4", "5"], bounds: rect() }),
  node({ nodeId: "4", role: "textbox", name: "Search", backendNodeId: 104, bounds: rect() }),
  node({ nodeId: "5", role: "button", name: "Go", backendNodeId: 105, bounds: rect() }),
  node({ nodeId: "6", role: "link", name: "Home", backendNodeId: 106, bounds: rect() }),
  node({
    nodeId: "7",
    role: "button",
    name: "Hidden",
    backendNodeId: 107,
    visible: false,
    bounds: rect(),
  }),
  node({ nodeId: "8", role: "heading", name: "Title", backendNodeId: 108, bounds: rect() }),
  node({ nodeId: "9", role: "button", name: "No bounds", backendNodeId: 109 }),
];

describe("rankAffordances", () => {
  it("ranks a form-scoped submit above a same-named button elsewhere", () => {
    const nodes: SemanticNode[] = [
      node({ nodeId: "1", role: "RootWebArea", name: "Page", childIds: ["2", "5"] }),
      node({ nodeId: "2", role: "main", childIds: ["3"], bounds: rect() }),
      node({ nodeId: "3", role: "button", name: "Sign In", backendNodeId: 201, bounds: rect() }),
      node({ nodeId: "5", role: "form", childIds: ["6", "7"], bounds: rect() }),
      node({ nodeId: "6", role: "textbox", name: "Email", backendNodeId: 202, bounds: rect() }),
      node({ nodeId: "7", role: "button", name: "Login", backendNodeId: 203, bounds: rect() }),
    ];

    const { affordances } = rankAffordances(nodes);

    expect(affordances[0]?.name).toBe("Login");
    expect(affordances[0]?.score).toBeGreaterThan(affordances[1]?.score ?? 0);
  });

  it("keeps only visible, actionable, measurable nodes", () => {
    const { affordances } = rankAffordances(NODES);

    expect(affordances.map((affordance) => affordance.name)).toEqual(["Go", "Search", "Home"]);
  });

  it("numbers duplicate role and name pairs", () => {
    const nodes = [
      node({ nodeId: "a", role: "button", name: "Add", backendNodeId: 201, bounds: rect() }),
      node({ nodeId: "b", role: "button", name: "Add", backendNodeId: 202, bounds: rect() }),
      node({ nodeId: "c", role: "button", name: "Other", backendNodeId: 203, bounds: rect() }),
    ];

    const { affordances } = rankAffordances(nodes);
    const adds = affordances.filter((affordance) => affordance.name === "Add");

    expect(adds.map((affordance) => affordance.ordinal)).toEqual([0, 1]);
  });

  it("ranks a button above a textbox and a link", () => {
    const { affordances } = rankAffordances(NODES);

    expect(affordances[0]?.role).toBe("button");
    expect(affordances[0]?.score).toBeGreaterThan(affordances[1]?.score ?? 0);
  });

  it("adds the nearest landmark as context", () => {
    const { affordances } = rankAffordances(NODES);
    const byName = new Map(affordances.map((affordance) => [affordance.name, affordance]));

    expect(byName.get("Go")?.ctx).toBe("form");
    expect(byName.get("Search")?.ctx).toBe("form");
    expect(byName.get("Home")?.ctx).toBe("main");
  });

  it("uses a named ancestor before a landmark", () => {
    const nodes = [
      node({ nodeId: "1", role: "main", childIds: ["2"], bounds: rect() }),
      node({
        nodeId: "2",
        role: "region",
        name: "Checkout",
        childIds: ["3"],
        bounds: rect(),
      }),
      node({
        nodeId: "3",
        role: "button",
        name: "Place order",
        backendNodeId: 3,
        bounds: rect(),
      }),
    ];

    const { affordances } = rankAffordances(nodes);

    expect(affordances[0]?.ctx).toBe('region "Checkout"');
  });

  it("caps the list and reports what it dropped", () => {
    const { affordances, omitted } = rankAffordances(NODES, { limit: 1 });

    expect(affordances).toHaveLength(1);
    expect(omitted).toBe(2);
  });
});

describe("renderAffordances", () => {
  const { affordances } = rankAffordances(NODES);

  it("renders every line under a generous budget", () => {
    const rendered = renderAffordances(affordances, { tokenBudget: 1000 });

    expect(rendered.included).toBe(3);
    expect(rendered.omitted).toBe(0);
    expect(rendered.text).toContain('button "Go" in form');
  });

  it("marks a control read from the DOM", () => {
    const { affordances: fromDom } = rankAffordances([
      {
        ...node({
          nodeId: "dom:9",
          role: "button",
          name: "Add employee",
          backendNodeId: 9,
          bounds: rect(),
        }),
        dom: true,
      },
    ]);
    expect(fromDom[0]?.dom).toBe(true);
    expect(renderAffordances(fromDom).text).toBe('button "Add employee" [dom]');
  });

  it("renders every affordance when no budget is given", () => {
    const nodes = Array.from({ length: 80 }, (_, index) =>
      node({
        nodeId: `b${index}`,
        role: "button",
        name: `Button ${index}`,
        backendNodeId: 300 + index,
        bounds: rect(),
      }),
    );

    const { affordances, omitted } = rankAffordances(nodes);
    const rendered = renderAffordances(affordances);

    expect(affordances).toHaveLength(80);
    expect(omitted).toBe(0);
    expect(rendered.included).toBe(80);
    expect(rendered.omitted).toBe(0);
  });

  it("stops at the budget and reports the rest", () => {
    const rendered = renderAffordances(affordances, { tokenBudget: 5 });

    expect(rendered.included).toBe(1);
    expect(rendered.omitted).toBe(2);
    expect(rendered.tokens).toBeLessThanOrEqual(5);
  });
});

describe("estimateTokens", () => {
  it("counts four characters per token, rounded up", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("")).toBe(0);
  });
});

describe("refs in affordances", () => {
  it("attaches a unique ref to every affordance", () => {
    const refs = buildRefMap(NODES, 1);
    const { affordances } = rankAffordances(NODES, { refs });

    expect(affordances.every((affordance) => affordance.ref !== undefined)).toBe(true);
    expect(new Set(affordances.map((affordance) => affordance.ref)).size).toBe(affordances.length);

    const rendered = renderAffordances(affordances);
    expect(rendered.text).toMatch(/^e[0-9a-z]+ button "Go"/);
  });
});

describe("icon-only controls", () => {
  it("shows the icon instead of (unnamed), with ordinals per icon", () => {
    const nodes = [
      node({ nodeId: "1", role: "button", backendNodeId: 1, bounds: rect() }),
      node({ nodeId: "2", role: "button", icon: "trash", backendNodeId: 2, bounds: rect() }),
      node({ nodeId: "3", role: "button", icon: "trash", backendNodeId: 3, bounds: rect() }),
    ];
    const ranked = rankAffordances(nodes);
    const text = renderAffordances(ranked.affordances).text;

    expect(text).toContain("button [icon: trash]");
    expect(text).toContain("button [icon: trash] #2");
    expect(text).toContain("button (unnamed)");
    expect(ranked.affordances.find((a) => a.icon === "trash")?.name).toBe("");
  });
});

describe("page content", () => {
  const big = { x: 0, y: 0, width: 200, height: 120 };

  it("names images with text and counts the rest and canvases", () => {
    const content = pageContent({
      nodes: [
        node({ nodeId: "1", role: "image", name: "Revenue by month", bounds: big }),
        node({ nodeId: "2", role: "image", bounds: big }),
        node({ nodeId: "3", role: "image", bounds: rect() }),
        node({ nodeId: "5", role: "image", name: "Avatar", bounds: rect() }),
        node({ nodeId: "4", role: "image", name: "hidden", visible: false, bounds: big }),
      ],
      canvas: 2,
      svg: 3,
    });

    // A small unlabeled image is an icon; a small named one (an avatar) still counts.
    expect(content).toEqual({
      images: ["Revenue by month", "Avatar"],
      unlabeled_images: 1,
      canvas: 2,
      svg: 3,
    });
    expect(renderPageContent(content)).toBe(
      'images: "Revenue by month", "Avatar"; 1 without text, 2 canvas, 3 svg drawings - call screenshot to see them',
    );
  });

  it("says nothing on a page with no images", () => {
    expect(renderPageContent(pageContent({ nodes: [] }))).toBeUndefined();
  });

  it("drops names before counts to fit a budget", () => {
    const content = {
      images: ["A long chart title", "Another chart"],
      unlabeled_images: 0,
      canvas: 0,
      svg: 0,
    };
    expect(renderPageContent(content, 40)).toBe("images: 2 more named");
  });
});

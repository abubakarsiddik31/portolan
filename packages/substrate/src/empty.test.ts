import { describe, expect, it } from "vitest";

import { emptyReason } from "./empty.js";
import type { SemanticNode } from "./engine.js";

function node(role: string, name: string, attributes?: Record<string, string>): SemanticNode {
  return {
    nodeId: `${role}:${name}`,
    role,
    name,
    backendNodeId: 1,
    ignored: false,
    visible: true,
    bounds: { x: 0, y: 0, width: 10, height: 10 },
    properties: {},
    childIds: [],
    ...(attributes !== undefined ? { attributes } : {}),
  };
}

const page = (url: string, nodes: SemanticNode[], clickable?: number) => ({
  snapshot: { url, nodes, ...(clickable !== undefined ? { clickable } : {}) },
});

describe("emptyReason", () => {
  it("is undefined for a page with controls", () => {
    expect(emptyReason(page("https://app.test/titles", [node("button", "New Title")]))).toBe(
      undefined,
    );
  });

  it("names a sign-in page, even though its form has controls", () => {
    const signIn = page("https://app.test/sign-in?next=%2Ftitles", [
      node("textbox", "Email"),
      node("textbox", "Password", { type: "password" }),
      node("button", "Sign In"),
    ]);
    expect(emptyReason(signIn)?.code).toBe("sign_in");
    expect(emptyReason(page("https://app.test/enter", []), { loginPath: "/enter" })?.code).toBe(
      "sign_in",
    );
  });

  it("names the requests a page was still waiting on", () => {
    const reason = emptyReason({
      ...page("https://app.test/titles", [node("progressbar", "Loading")]),
      unsettled: { pending: ["https://app.test/api/v1/titles?page=1"] },
    });
    expect(reason?.code).toBe("loading");
    expect(reason?.message).toContain("/api/v1/titles?page=1");
  });

  it("names the wait-for a page never showed", () => {
    const reason = emptyReason({
      ...page("https://app.test/titles", []),
      unsettled: { pending: [], waitingFor: "main table" },
    });
    expect(reason).toEqual({
      code: "loading",
      message:
        "page on /titles never showed main table (the wait-for); check the selector, or raise settleMs",
    });
  });

  it("tells a page the accessibility tree cannot see from an empty one", () => {
    expect(emptyReason(page("https://app.test/titles", [], 42))?.message).toMatch(
      /DOM has 42 visible clickable elements .* accessibility tree has no controls/,
    );
    expect(emptyReason(page("https://app.test/titles", []))?.code).toBe("no_controls");
  });

  it("does not call a signed-in home page a sign-in page when the form lives at /", () => {
    const home = page("https://app.test/", [node("button", "New Title")]);
    expect(emptyReason(home, { loginPath: "/" })).toBe(undefined);
    const form = page("https://app.test/", [node("textbox", "Password", { type: "password" })]);
    expect(emptyReason(form, { loginPath: "/" })?.code).toBe("sign_in");
  });
});

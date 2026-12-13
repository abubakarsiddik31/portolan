import type { OpDef } from "@abubakarsiddiik/protocol";
import { ruleMatchesLabel } from "@abubakarsiddiik/substrate";
import { describe, expect, it } from "vitest";

import {
  agedOf,
  buildCapabilities,
  coverageOf,
  DEFAULT_RULES,
  DISABLED_BY_DESIGN,
  formatCoverage,
  gapsOf,
} from "./capabilities.js";
import type { DomDiscovery } from "./dom.js";
import type { OpProposal, SurfaceAction } from "./types.js";

function op(name: string, from: string, to: string): OpDef {
  return {
    name,
    version: 1,
    summary: name,
    params: { type: "object", properties: {}, required: [], additionalProperties: false },
    returns: { type: "object" },
    from: [from],
    to: [to],
    post: [],
    effect: "read",
    impls: [{ tier: "url", route: "/" + name, extract: { kind: "none" } }],
    status: "degraded",
  };
}

function proposal(
  name: string,
  from: string,
  to: string,
  trigger: OpProposal["trigger"],
): OpProposal {
  return { op: op(name, from, to), source: "dom", provenance: "test", confidence: "high", trigger };
}

const surface: SurfaceAction[] = [
  { page: "home", kind: "link", name: "Cart", target: "cart", href: "/cart" },
  { page: "home", kind: "form", name: "Search" },
  { page: "home", kind: "button", name: "Add Application" },
  { page: "home", kind: "button", name: "Sign out" },
];

function discovery(): DomDiscovery {
  return {
    origins: ["http://app.test"],
    states: [
      { id: "home", url: "/", marks: [] },
      { id: "cart", url: "/cart", marks: [] },
    ],
    proposals: [],
    tasks: [],
    surface,
    visited: ["http://app.test/"],
    pages: ["home"],
  };
}

describe("buildCapabilities", () => {
  it("keeps a link mapped when the existing map already has its op", () => {
    const existing: OpProposal = {
      op: op("open_cart", "home", "cart"),
      source: "dom",
      provenance: "existing map",
      confidence: "high",
    };

    const ledger = buildCapabilities({
      site: "app",
      discovery: discovery(),
      proposals: [existing],
      now: "2026-11-17T00:00:00.000Z",
    });

    expect(ledger.capabilities.find((item) => item.trigger.name === "Cart")).toMatchObject({
      status: "mapped",
      op: "open_cart",
    });
  });

  it("separates mapped, missing, and excluded actions", () => {
    const ledger = buildCapabilities({
      site: "app",
      discovery: discovery(),
      proposals: [
        proposal("open_cart", "home", "cart", { kind: "link", name: "Cart", page: "home" }),
        proposal("search", "home", "home", { kind: "form", name: "Search", page: "home" }),
      ],
      now: "2026-11-17T00:00:00.000Z",
    });

    const byName = new Map(ledger.capabilities.map((item) => [item.trigger.name, item]));
    expect(byName.get("Cart")?.status).toBe("mapped");
    expect(byName.get("Search")?.status).toBe("mapped");
    expect(byName.get("Add Application")?.status).toBe("missing");
    expect(byName.get("Sign out")?.status).toBe("excluded");

    expect(coverageOf(ledger)).toMatchObject({
      total: 4,
      mapped: 2,
      missing: 1,
      excluded: 1,
      ratio: 2 / 3,
    });
    expect(gapsOf(ledger).map((item) => item.trigger.name)).toEqual(["Add Application"]);
  });

  it("does not map a trigger whose only proposal failed verification", () => {
    const ledger = buildCapabilities({
      site: "app",
      discovery: discovery(),
      proposals: [
        proposal("open_cart", "home", "cart", { kind: "link", name: "Cart", page: "home" }),
      ],
      unverified: new Map([["open_cart", "open_cart did not verify: every impl failed"]]),
      now: "2026-11-17T00:00:00.000Z",
    });

    expect(ledger.capabilities.find((item) => item.trigger.name === "Cart")).toEqual(
      expect.objectContaining({
        status: "missing",
        reason: "open_cart did not verify: every impl failed",
      }),
    );
  });

  it("keeps a trigger mapped when a verified op also covers it", () => {
    const ledger = buildCapabilities({
      site: "app",
      discovery: discovery(),
      proposals: [
        proposal("open_cart_2", "home", "cart", { kind: "link", name: "Cart", page: "home" }),
        proposal("open_cart", "home", "cart", { kind: "link", name: "Cart", page: "home" }),
      ],
      unverified: new Map([["open_cart_2", "did not verify"]]),
      now: "2026-11-17T00:00:00.000Z",
    });

    expect(ledger.capabilities.find((item) => item.trigger.name === "Cart")).toMatchObject({
      status: "mapped",
      op: "open_cart",
    });
  });

  it("keeps a manual exclusion across rediscovery", () => {
    const first = buildCapabilities({
      site: "app",
      discovery: discovery(),
      proposals: [],
      now: "2026-11-17T00:00:00.000Z",
    });

    const add = first.capabilities.find((item) => item.trigger.name === "Add Application");
    if (add === undefined) throw new Error("fixture is missing Add Application");
    add.status = "excluded";
    add.source = "manual";
    add.reason = "requires a paid plan";

    const next = buildCapabilities({
      site: "app",
      discovery: discovery(),
      proposals: [],
      previous: first,
      now: "2026-11-18T00:00:00.000Z",
    });

    expect(next.capabilities.find((item) => item.id === add.id)).toMatchObject({
      status: "excluded",
      source: "manual",
      reason: "requires a paid plan",
    });
  });

  it("maps a hand-added missing capability once a verified op covers it", () => {
    const ledger = {
      schema: 1 as const,
      site: "app",
      generated_at: "2026-11-17T00:00:00.000Z",
      capabilities: [
        {
          id: "titles.button.draft",
          page: "titles",
          trigger: { kind: "button" as const, name: "Draft" },
          status: "missing" as const,
          source: "manual" as const,
        },
        {
          id: "titles.button.delete",
          page: "titles",
          trigger: { kind: "button" as const, name: "Delete" },
          status: "excluded" as const,
          source: "manual" as const,
          reason: "destructive",
        },
      ],
    };
    const covered = [
      proposal("draft", "titles", "titles", { kind: "button", name: "Draft", page: "titles" }),
      proposal("delete", "titles", "titles", { kind: "button", name: "Delete", page: "titles" }),
    ];

    const next = buildCapabilities({ site: "app", proposals: covered, previous: ledger });

    expect(next.capabilities.find((item) => item.id === "titles.button.draft")).toMatchObject({
      status: "mapped",
      op: "draft",
      source: "manual",
    });
    // A decision to exclude is not undone by an op that happens to cover it.
    expect(next.capabilities.find((item) => item.id === "titles.button.delete")?.status).toBe(
      "excluded",
    );
  });

  it("keeps a control record --gaps saw write excluded across rediscovery", () => {
    const first = buildCapabilities({ site: "app", discovery: discovery(), proposals: [] });
    const add = first.capabilities.find((item) => item.trigger.name === "Add Application");
    if (add === undefined) throw new Error("fixture is missing Add Application");
    add.status = "excluded";
    add.category = "write";
    add.reason = "sends POST /api/applications";

    const next = buildCapabilities({
      site: "app",
      discovery: discovery(),
      proposals: [],
      previous: first,
    });
    expect(next.capabilities.find((item) => item.id === add.id)).toMatchObject({
      status: "excluded",
      category: "write",
      reason: "sends POST /api/applications",
    });
  });

  it("keeps code capabilities and marks vanished live ones removed", () => {
    const first = buildCapabilities({
      site: "app",
      discovery: discovery(),
      proposals: [],
      now: "2026-11-17T00:00:00.000Z",
    });

    first.capabilities.push({
      id: "api.create",
      page: "api",
      trigger: { kind: "button", name: "Create" },
      status: "missing",
      source: "code",
    });
    first.capabilities.push({
      id: "home.button.legacy",
      page: "home",
      trigger: { kind: "button", name: "Legacy" },
      status: "mapped",
      source: "live",
      op: "legacy",
    });

    const next = buildCapabilities({
      site: "app",
      discovery: { ...discovery(), surface: [] },
      proposals: [],
      previous: first,
      now: "2026-11-18T00:00:00.000Z",
    });

    const byId = new Map(next.capabilities.map((item) => [item.id, item]));
    expect(byId.get("api.create")?.status).toBe("missing");
    expect(byId.get("home.button.legacy")).toMatchObject({
      status: "removed",
      stale_since: "2026-11-18T00:00:00.000Z",
    });
  });

  const ledgerWith = (items: Array<[string, string, string]>) => ({
    schema: 1 as const,
    site: "app",
    generated_at: "2026-11-17T00:00:00.000Z",
    capabilities: items.map(([page, name, status]) => ({
      id: `${page}.button.${name.toLowerCase()}`,
      page,
      trigger: { kind: "button" as const, name },
      status: status as "mapped" | "missing",
      source: "live" as const,
      ...(status === "mapped" ? { op: "known" } : {}),
    })),
  });

  it("keeps live capabilities when the run did not crawl at all", () => {
    const next = buildCapabilities({
      site: "app",
      proposals: [],
      previous: ledgerWith([
        ["home", "Export", "mapped"],
        ["settings", "Save", "missing"],
      ]),
    });

    expect(next.capabilities.map((item) => item.status).sort()).toEqual(["mapped", "missing"]);
  });

  it("maps a previously missing capability when a trace op now covers it", () => {
    const next = buildCapabilities({
      site: "app",
      proposals: [
        proposal("op_export", "home", "home", { kind: "button", name: "Export", page: "home" }),
      ],
      previous: ledgerWith([["home", "Export", "missing"]]),
    });

    expect(next.capabilities[0]).toMatchObject({ status: "mapped", op: "op_export" });
  });

  it("does not mark pages removed that a partial crawl never reached", () => {
    const next = buildCapabilities({
      site: "app",
      discovery: { ...discovery(), surface: [], pages: ["home"] },
      proposals: [],
      previous: ledgerWith([
        ["home", "Legacy", "mapped"],
        ["settings", "Save", "mapped"],
      ]),
    });

    const byPage = new Map(next.capabilities.map((item) => [item.page, item.status]));
    expect(byPage.get("home")).toBe("removed");
    expect(byPage.get("settings")).toBe("mapped");
  });

  it("marks a control that was disabled everywhere as unavailable, not missing", () => {
    const ledger = buildCapabilities({
      site: "app",
      discovery: {
        ...discovery(),
        surface: [
          { page: "home", kind: "button", name: "Next", disabled: true },
          { page: "home", kind: "button", name: "Export" },
        ],
      },
      proposals: [],
      now: "2026-11-17T00:00:00.000Z",
    });

    const next = ledger.capabilities.find((item) => item.trigger.name === "Next");
    expect(next).toMatchObject({
      status: "unavailable",
      precondition: "disabled on home in this data",
    });
    expect(ledger.capabilities.find((item) => item.trigger.name === "Export")?.status).toBe(
      "missing",
    );

    const coverage = coverageOf(ledger);
    expect(coverage).toMatchObject({ missing: 1, unavailable: 1, ratio: 0 });
    expect(gapsOf(ledger).map((item) => item.trigger.name)).toEqual(["Export"]);
  });

  it("explains an exclusion by category, and leaves a bell and a question alone", () => {
    const ledger = buildCapabilities({
      site: "app",
      discovery: {
        ...discovery(),
        surface: [
          { page: "home", kind: "button", name: "Sign out" },
          { page: "home", kind: "button", name: "Delete account" },
          { page: "home", kind: "button", name: "Notifications" },
          { page: "home", kind: "button", name: "What is a map?" },
          { page: "home", kind: "button", name: "Open devtools" },
        ],
      },
      proposals: [],
      rules: [{ category: "dev-only", label: "devtools", reason: "not part of the app" }],
    });

    const byName = new Map(ledger.capabilities.map((item) => [item.trigger.name, item]));
    expect(byName.get("Sign out")).toMatchObject({ status: "excluded", category: "session" });
    expect(byName.get("Delete account")?.reason).toContain("destructive: removes data");
    expect(byName.get("Open devtools")).toMatchObject({
      status: "excluded",
      category: "dev-only",
    });
    expect(byName.get("Notifications")?.status).toBe("missing");
    expect(byName.get("What is a map?")?.status).toBe("missing");
  });

  it("stamps last_seen and last_verified, and carries them for unseen pages", () => {
    const first = buildCapabilities({
      site: "app",
      discovery: discovery(),
      proposals: [
        proposal("open_cart", "home", "cart", { kind: "link", name: "Cart", page: "home" }),
      ],
      verified: new Set(["open_cart"]),
      now: "2026-11-17T00:00:00.000Z",
    });
    const cart = first.capabilities.find((item) => item.trigger.name === "Cart");
    expect(cart).toMatchObject({
      last_seen: "2026-11-17T00:00:00.000Z",
      last_verified: "2026-11-17T00:00:00.000Z",
    });
    expect(first.capabilities.find((item) => item.trigger.name === "Search")).not.toHaveProperty(
      "last_verified",
    );

    const second = buildCapabilities({
      site: "app",
      proposals: [],
      previous: first,
      now: "2026-11-25T00:00:00.000Z",
    });
    expect(second.capabilities.find((item) => item.trigger.name === "Cart")).toMatchObject({
      last_seen: "2026-11-17T00:00:00.000Z",
    });

    const day = 86_400_000;
    const aged = agedOf(second, 7 * day, Date.parse("2026-11-25T00:00:00.000Z"));
    expect(aged.map((item) => item.trigger.name)).toContain("Cart");
    expect(agedOf(second, 30 * day, Date.parse("2026-11-25T00:00:00.000Z"))).toEqual([]);
  });

  it("calls an op that used to work and now fails stale, not missing", () => {
    const first = buildCapabilities({
      site: "app",
      discovery: discovery(),
      proposals: [
        proposal("open_cart", "home", "cart", { kind: "link", name: "Cart", page: "home" }),
      ],
      now: "2026-11-17T00:00:00.000Z",
    });

    const next = buildCapabilities({
      site: "app",
      discovery: discovery(),
      proposals: [
        proposal("open_cart", "home", "cart", { kind: "link", name: "Cart", page: "home" }),
      ],
      unverified: new Map([["open_cart", "open_cart did not verify: locator missing"]]),
      previous: first,
      now: "2026-11-18T00:00:00.000Z",
    });

    expect(next.capabilities.find((item) => item.trigger.name === "Cart")).toMatchObject({
      status: "stale",
      stale_since: "2026-11-18T00:00:00.000Z",
    });
    expect(next.capabilities.find((item) => item.trigger.name === "Add Application")?.status).toBe(
      "missing",
    );
  });

  const clickOp = (name: string, from: string[], buttonName: string): OpProposal => {
    const base = op(name, from[0] ?? "home", from[0] ?? "home");
    return {
      op: {
        ...base,
        from,
        impls: [
          {
            tier: "ui",
            steps: [{ do: "click", target: { role: "button", name: buttonName, ordinal: 0 } }],
            extract: { kind: "none" },
          },
        ],
      },
      source: "traces",
      provenance: "test",
      confidence: "medium",
    };
  };

  const menuOn = (pages: string[]): SurfaceAction[] =>
    pages.map((page) => ({
      page,
      kind: "button" as const,
      name: "Account menu",
      landmark: "banner",
    }));

  it("collapses a layout control seen on many pages into one capability", () => {
    const pages = ["a", "b", "c", "d"];
    const ledger = buildCapabilities({
      site: "app",
      discovery: { ...discovery(), surface: menuOn(pages) },
      proposals: [clickOp("open_account", ["c"], "Account menu")],
    });

    expect(ledger.capabilities).toHaveLength(1);
    expect(ledger.capabilities[0]).toMatchObject({
      id: "global.button.account_menu",
      pages,
      status: "mapped",
      op: "open_account",
    });

    const perPage = buildCapabilities({
      site: "app",
      discovery: { ...discovery(), surface: menuOn(pages) },
      proposals: [],
      dedupe: false,
    });
    expect(perPage.capabilities).toHaveLength(4);
  });

  it("does not merge a control on fewer than three pages, or outside a landmark", () => {
    const few = buildCapabilities({
      site: "app",
      discovery: { ...discovery(), surface: menuOn(["a", "b"]) },
      proposals: [],
    });
    expect(few.capabilities).toHaveLength(2);

    const body = buildCapabilities({
      site: "app",
      discovery: {
        ...discovery(),
        surface: ["a", "b", "c"].map((page) => ({
          page,
          kind: "button" as const,
          name: "Save",
        })),
      },
      proposals: [],
    });
    expect(body.capabilities).toHaveLength(3);
  });

  it("does not report the per-page entries of an earlier ledger as removed", () => {
    const pages = ["a", "b", "c"];
    const old = buildCapabilities({
      site: "app",
      discovery: { ...discovery(), surface: menuOn(pages) },
      proposals: [],
      dedupe: false,
    });

    const next = buildCapabilities({
      site: "app",
      discovery: { ...discovery(), surface: menuOn(pages), pages },
      proposals: [],
      previous: old,
    });
    expect(next.capabilities.map((item) => item.status)).toEqual(["missing"]);
  });

  it("covers a templated name by what was recorded", () => {
    const ledger = buildCapabilities({
      site: "app",
      discovery: {
        ...discovery(),
        surface: [{ page: "home", kind: "button", name: "Active {count}", sample: "Active 1" }],
      },
      proposals: [clickOp("filter_active", ["home"], "Active 7")],
    });

    expect(ledger.capabilities[0]).toMatchObject({
      status: "mapped",
      op: "filter_active",
      sample: "Active 1",
    });
  });

  it("covers the capability a run was recorded for, whatever the label says", () => {
    const recorded: OpProposal = {
      ...clickOp("op_x", ["home"], "Something else"),
      capability: "home.button.add_application",
    };

    const ledger = buildCapabilities({
      site: "app",
      discovery: discovery(),
      proposals: [recorded],
    });

    expect(
      ledger.capabilities.find((item) => item.trigger.name === "Add Application"),
    ).toMatchObject({ status: "mapped", op: "op_x" });
  });
});

describe("default rules for icon-only controls", () => {
  const category = (label: string) =>
    DEFAULT_RULES.find((rule) => ruleMatchesLabel(rule, label))?.category;

  it("classify a trash, power or close icon like the words they stand for", () => {
    expect(category("[icon: trash]")).toBe("destructive");
    expect(category("[icon: trash can]")).toBe("destructive");
    expect(category("[icon: power]")).toBe("session");
    expect(category("[icon: close]")).toBe("layout");
    expect(category("[icon: settings]")).toBeUndefined();
    // The icon words count only in an icon label, not in a page's own text.
    expect(category("Recycle bin")).toBeUndefined();
  });
});

describe("formatCoverage", () => {
  const counts = {
    total: 0,
    mapped: 0,
    missing: 0,
    excluded: 0,
    stale: 0,
    unavailable: 0,
    removed: 0,
  };

  it("does not call a near-empty crawl 100%", () => {
    expect(formatCoverage({ ...counts, ratio: 1 })).toContain("nothing discovered");
    expect(formatCoverage({ ...counts, total: 1, mapped: 1, ratio: 1 })).toContain(
      "only 1 control discovered",
    );
  });

  it("gives a percentage once there is something to measure", () => {
    expect(formatCoverage({ ...counts, total: 4, mapped: 3, missing: 1, ratio: 0.75 })).toContain(
      "75% of actionable",
    );
  });
});

describe("formatCoverage names what the percentage leaves out", () => {
  const counts = {
    total: 0,
    mapped: 0,
    missing: 0,
    excluded: 0,
    stale: 0,
    unavailable: 0,
    removed: 0,
  };

  it("lists excluded, unavailable and stale next to the percentage", () => {
    const line = formatCoverage({
      ...counts,
      total: 49,
      mapped: 21,
      excluded: 17,
      unavailable: 9,
      stale: 2,
      ratio: 1,
    });
    expect(line).toContain("(100% of actionable; 17 excluded, 9 unavailable, 2 stale not counted)");
  });

  it("says nothing extra when nothing is left out", () => {
    expect(formatCoverage({ ...counts, total: 2, mapped: 2, ratio: 1 })).toMatch(
      /\(100% of actionable\)$/,
    );
  });
});

describe("destructive label rules", () => {
  const destructive = DEFAULT_RULES.find((rule) => rule.category === "destructive");

  it("covers discard, clear, reset, purge, erase and wipe", () => {
    if (destructive === undefined) throw new Error("no destructive rule");
    for (const label of ["DISCARD", "Clear history", "Reset", "Purge", "Erase", "Wipe all"]) {
      expect(ruleMatchesLabel(destructive, label)).toBe(true);
    }
    expect(ruleMatchesLabel(destructive, "Save")).toBe(false);
  });
});

describe("disabled_by_design rules", () => {
  const ledger = (actions: SurfaceAction[]) =>
    buildCapabilities({
      site: "app",
      discovery: { ...discovery(), surface: actions },
      proposals: [],
      rules: [
        { category: DISABLED_BY_DESIGN, label: "^(Prev|Send)$", reason: "needs input or a page" },
      ],
      now: "2026-12-13T00:00:00.000Z",
    });

  it("excludes a matching control while it is disabled, instead of calling it unavailable", () => {
    const result = ledger([
      { page: "list", kind: "button", name: "Prev", disabled: true },
      { page: "chat", kind: "button", name: "Send", disabled: true },
      { page: "list", kind: "button", name: "Export", disabled: true },
    ]);
    const byName = new Map(result.capabilities.map((item) => [item.trigger.name, item]));

    expect(byName.get("Prev")).toMatchObject({
      status: "excluded",
      category: DISABLED_BY_DESIGN,
      reason: "disabled by design: needs input or a page",
    });
    expect(byName.get("Send")?.status).toBe("excluded");
    // Not matched by the rule: still unavailable.
    expect(byName.get("Export")?.status).toBe("unavailable");

    const coverage = coverageOf(result);
    expect(coverage.unavailable).toBe(1);
    expect(coverage.excluded).toBe(2);
  });

  it("leaves the same control actionable when it is enabled", () => {
    const result = ledger([{ page: "list", kind: "button", name: "Prev" }]);
    expect(result.capabilities[0]?.status).toBe("missing");
  });
});

describe("capability ids", () => {
  it("are the same for a control whose count changed", () => {
    const at = (name: string) =>
      buildCapabilities({
        site: "app",
        discovery: {
          ...discovery(),
          // Discovery records `All 122` as the template `All {count}`.
          surface: [{ page: "list", kind: "button", name: "All {count}", sample: name }],
        },
        proposals: [],
      }).capabilities[0]?.id;
    expect(at("All 122")).toBe(at("All 123"));
  });
});

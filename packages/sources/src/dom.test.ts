import { templateName } from "@abubakarsiddiik/protocol";
import type { SemanticNode, Snapshot, Substrate } from "@abubakarsiddiik/substrate";
import { describe, expect, it } from "vitest";
import { discoverDom } from "./dom.js";

function node(input: Partial<SemanticNode> & { nodeId: string; role: string }): SemanticNode {
  return {
    name: "",
    ignored: false,
    visible: true,
    properties: {},
    childIds: [],
    ...input,
  };
}

function page(url: string, nodes: SemanticNode[]): Snapshot {
  return { doc: 1, v: 1, url, title: url, nodes };
}

const home = page("http://app.test/", [
  node({ nodeId: "root", role: "RootWebArea", name: "Home", childIds: ["form", "cart", "book"] }),
  node({
    nodeId: "form",
    role: "form",
    name: "Search",
    attributes: { method: "get", action: "/search" },
    childIds: ["q", "submit"],
  }),
  node({
    nodeId: "q",
    role: "textbox",
    name: "Search books",
    attributes: { name: "q", type: "search" },
  }),
  node({ nodeId: "submit", role: "button", name: "Search" }),
  node({
    nodeId: "cart",
    role: "link",
    name: "Cart",
    attributes: { href: "/cart" },
  }),
  node({
    nodeId: "book",
    role: "link",
    name: "Compilers at Dawn",
    attributes: { href: "/products/123" },
  }),
]);

const cart = page("http://app.test/cart", [
  node({ nodeId: "root", role: "RootWebArea", name: "Cart", childIds: [] }),
]);

const product = page("http://app.test/products/123", [
  node({ nodeId: "root", role: "RootWebArea", name: "Product", childIds: [] }),
]);

const search = page("http://app.test/search", [
  node({ nodeId: "root", role: "RootWebArea", name: "Search", childIds: [] }),
]);

function fakeSubstrate(visited: string[]): Substrate {
  const pages = new Map([
    ["/", home],
    ["/cart", cart],
    ["/products/123", product],
    ["/search", search],
  ]);

  return {
    goto: async (url: string) => {
      visited.push(url);
      const path = new URL(url).pathname;
      return { snapshot: pages.get(path) ?? home, refs: undefined };
    },
  } as unknown as Substrate;
}

describe("discoverDom", () => {
  it("turns links into url read ops and forms into typed ops", async () => {
    const visited: string[] = [];
    const result = await discoverDom({
      site: "app",
      url: "http://app.test/",
      substrate: fakeSubstrate(visited),
      maxPages: 10,
    });

    expect(result.states.map((state) => state.id).sort()).toEqual(
      ["cart", "home", "products", "search"].sort(),
    );

    const cartOp = result.proposals.find((proposal) => proposal.op.name === "open_cart");
    expect(cartOp?.op).toMatchObject({
      effect: "read",
      from: ["home"],
      to: ["cart"],
      impls: [{ tier: "url", route: "/cart" }],
    });

    const productOp = result.proposals.find((proposal) => proposal.op.name === "open_products");
    expect(productOp?.op.params).toMatchObject({
      required: ["id"],
      properties: { id: { type: "string" } },
    });
    expect(productOp?.op.impls[0]).toMatchObject({ tier: "url", route: "/products/{id}" });

    const searchOp = result.proposals.find((proposal) => proposal.op.name === "search");
    expect(searchOp?.op).toMatchObject({
      effect: "read",
      from: ["home"],
      to: ["search"],
      params: {
        type: "object",
        properties: { q: { type: "string" } },
        required: ["q"],
        additionalProperties: false,
      },
    });
    expect(searchOp?.op.impls.map((impl) => impl.tier)).toEqual(["url", "ui"]);

    expect(result.tasks).toContainEqual(
      expect.objectContaining({ kind: "add_params", op: "search" }),
    );
    expect(visited).toContain("http://app.test/cart");
    expect(visited).toContain("http://app.test/products/123");

    expect(result.surface).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "link", name: "Cart", target: "cart" }),
        expect.objectContaining({ kind: "form", name: "Search" }),
      ]),
    );
  });

  it("ignores links that are not same-site pages", async () => {
    const pageWithLinks = page("http://app.test/", [
      node({
        nodeId: "root",
        role: "RootWebArea",
        name: "Home",
        childIds: ["linkedin", "pdf", "anchor"],
      }),
      node({
        nodeId: "linkedin",
        role: "link",
        name: "LinkedIn",
        attributes: { href: "linkedin.com/in/ada" },
      }),
      node({
        nodeId: "pdf",
        role: "link",
        name: "Resume PDF",
        attributes: { href: "/resume.pdf" },
      }),
      node({
        nodeId: "anchor",
        role: "link",
        name: "Section",
        attributes: { href: "#features" },
      }),
    ]);

    const result = await discoverDom({
      site: "app",
      url: "http://app.test/",
      substrate: {
        goto: async () => ({ snapshot: pageWithLinks, refs: undefined }),
      } as unknown as Substrate,
      maxPages: 1,
    });

    expect(result.proposals).toEqual([]);
    expect(result.states.map((state) => state.id)).toEqual(["home"]);
  });

  it("treats a form with no method as a write", async () => {
    const loginPage = page("http://app.test/login", [
      node({ nodeId: "root", role: "RootWebArea", name: "Sign in", childIds: ["form"] }),
      node({
        nodeId: "form",
        role: "form",
        name: "Sign in",
        childIds: ["email", "submit"],
      }),
      node({ nodeId: "email", role: "textbox", name: "Email", attributes: { name: "email" } }),
      node({ nodeId: "submit", role: "button", name: "Login" }),
    ]);

    const result = await discoverDom({
      site: "app",
      url: "http://app.test/login",
      substrate: {
        goto: async () => ({ snapshot: loginPage, refs: undefined }),
      } as unknown as Substrate,
      maxPages: 1,
    });

    const login = result.proposals.find((proposal) => proposal.op.name === "login");
    expect(login?.op.effect).toBe("write");
    expect(login?.op.impls.map((impl) => impl.tier)).toEqual(["ui"]);
  });

  it("does not duplicate names or targets already in the map", async () => {
    const result = await discoverDom({
      site: "app",
      url: "http://app.test/",
      substrate: fakeSubstrate([]),
      reserved: { names: ["search"], linkTargets: ["cart"] },
    });

    expect(result.proposals.some((proposal) => proposal.op.name === "search")).toBe(false);
    expect(result.proposals.some((proposal) => proposal.op.name === "open_cart")).toBe(false);
  });

  it("records a button that is disabled as disabled, and enabled once any visit enables it", async () => {
    const withButtons = (disabled: boolean): Snapshot =>
      page("http://app.test/cart", [
        node({ nodeId: "root", role: "RootWebArea", name: "Cart", childIds: ["next", "pay"] }),
        node({ nodeId: "next", role: "button", name: "Next", properties: { disabled: true } }),
        node({ nodeId: "pay", role: "button", name: "Pay", properties: { disabled } }),
      ]);
    const root = page("http://app.test/", [
      node({ nodeId: "root", role: "RootWebArea", name: "Home", childIds: ["l1", "l2"] }),
      node({ nodeId: "l1", role: "link", name: "One", attributes: { href: "/cart" } }),
    ]);
    const substrate = {
      goto: async (url: string) => ({
        snapshot: new URL(url).pathname === "/" ? root : withButtons(false),
        refs: undefined,
      }),
    } as unknown as Substrate;

    const result = await discoverDom({ site: "app", url: "http://app.test/", substrate });
    const byName = new Map(result.surface.map((action) => [action.name, action]));

    expect(byName.get("Next")?.disabled).toBe(true);
    expect(byName.get("Pay")?.disabled).toBeUndefined();
  });

  it("says when a page with controls never showed the wait-for", async () => {
    const cart = page("http://app.test/cart", [
      node({ nodeId: "root", role: "RootWebArea", name: "Cart", childIds: ["pay"] }),
      node({
        nodeId: "pay",
        role: "button",
        name: "Pay",
        backendNodeId: 7,
        bounds: { x: 0, y: 0, width: 60, height: 20 },
      }),
    ]);
    const substrate = {
      goto: async () => ({
        snapshot: cart,
        refs: undefined,
        unsettled: { pending: [], waitingFor: "main table" },
      }),
    } as unknown as Substrate;

    const result = await discoverDom({ site: "app", url: "http://app.test/cart", substrate });
    expect(result.empty).toEqual([
      {
        url: "http://app.test/cart",
        code: "loading",
        reason:
          "page on /cart never showed main table (the wait-for); check the selector, or raise settleMs",
      },
    ]);
  });
});

describe("discoverDom context", () => {
  it("tells two Delete buttons apart by the row or panel they sit in", async () => {
    const keys = page("http://app.test/keys", [
      node({
        nodeId: "root",
        role: "RootWebArea",
        name: "Keys",
        childIds: ["h1", "table", "danger"],
      }),
      node({ nodeId: "h1", role: "heading", name: "API keys", properties: { level: 1 } }),
      node({ nodeId: "table", role: "table", name: "Keys", childIds: ["row"] }),
      node({ nodeId: "row", role: "row", name: "ci-prod  created today", childIds: ["del1"] }),
      node({ nodeId: "del1", role: "button", name: "Delete" }),
      node({ nodeId: "danger", role: "region", name: "Danger zone", childIds: ["del2"] }),
      node({ nodeId: "del2", role: "button", name: "Delete" }),
    ]);

    const result = await discoverDom({
      site: "app",
      url: "http://app.test/keys",
      substrate: {
        goto: async () => ({ snapshot: keys, refs: undefined }),
      } as unknown as Substrate,
      maxPages: 1,
    });

    const contexts = result.surface
      .filter((action) => action.name === "Delete")
      .map((action) => action.context);

    expect(contexts).toContainEqual({
      page: "API keys",
      control: "Delete",
      subject: "ci-prod created today",
      section: 'table "Keys"',
    });
    expect(contexts).toContainEqual({
      page: "API keys",
      control: "Delete",
      section: 'region "Danger zone"',
    });
  });
});

describe("templateName", () => {
  it("templates data in a name but keeps a leading number", () => {
    expect(templateName("Active 1")).toBe("Active {count}");
    expect(templateName("Inbox (12)")).toBe("Inbox ({count})");
    expect(templateName("Delete a@x.com")).toBe("Delete {email}");
    expect(templateName("Remove b@y.org from organization")).toBe(
      "Remove {email} from organization",
    );
    expect(templateName("30 days")).toBe("30 days");
    expect(templateName("7")).toBe("7");
    expect(templateName("Save")).toBe("Save");
  });
});

describe("discoverDom layout controls and rows", () => {
  const withLandmark = (path: string, rowEmail: string): Snapshot =>
    page(`http://app.test${path}`, [
      node({ nodeId: "root", role: "RootWebArea", name: path, childIds: ["hdr", "row", "l"] }),
      node({ nodeId: "hdr", role: "banner", name: "", childIds: ["menu"] }),
      node({ nodeId: "menu", role: "button", name: "Account menu" }),
      node({ nodeId: "row", role: "row", name: "", childIds: ["del"] }),
      node({ nodeId: "del", role: "button", name: `Delete ${rowEmail}` }),
      node({ nodeId: "l", role: "link", name: "Next", attributes: { href: "/p2" } }),
    ]);

  it("records the landmark, and collapses rows that differ only by data", async () => {
    const substrate = {
      goto: async (url: string) => ({
        snapshot: withLandmark(new URL(url).pathname === "/" ? "/" : "/p2", "a@x.com"),
        refs: undefined,
      }),
    } as unknown as Substrate;

    const result = await discoverDom({ site: "app", url: "http://app.test/", substrate });
    const menu = result.surface.find((action) => action.name === "Account menu");
    expect(menu?.landmark).toBe("banner");

    const rows = result.surface.filter((action) => action.name.startsWith("Delete"));
    expect(rows.every((action) => action.name === "Delete {email}")).toBe(true);
    expect(rows[0]?.sample).toBe("Delete a@x.com");
  });
});

describe("discoverDom entry points, routes and exploration", () => {
  const shell = (path: string, children: SemanticNode[]): Snapshot =>
    page(`http://app.test${path}`, [
      node({
        nodeId: "root",
        role: "RootWebArea",
        name: path,
        childIds: children.map((child) => child.nodeId),
      }),
      ...children,
    ]);

  it("crawls several entry points in one discovery and reports routes it did not reach", async () => {
    const visited: string[] = [];
    const substrate = {
      goto: async (url: string) => {
        visited.push(new URL(url).pathname);
        return { snapshot: shell(new URL(url).pathname, []), refs: undefined };
      },
    } as unknown as Substrate;

    const result = await discoverDom({
      site: "app",
      url: "http://app.test/admin",
      urls: ["http://app.test/profile"],
      substrate,
      routes: ["/admin", "/profile", "/app/kb/:id/files"],
    });

    expect(visited).toEqual(["/admin", "/profile"]);
    expect(result.pages.sort()).toEqual(["admin", "profile"]);
    expect(result.unreached).toEqual(["/app/kb/:id/files"]);
  });
});

describe("icon-only controls", () => {
  it("records them by icon, with an icon locator", async () => {
    const children = [
      node({ nodeId: "gear", role: "link", icon: "settings", attributes: { href: "/settings" } }),
      node({ nodeId: "bin", role: "button", icon: "trash" }),
      node({ nodeId: "blank", role: "button" }),
    ];
    const clicked: string[] = [];
    const substrate = {
      goto: async (url: string) => {
        const path = new URL(url).pathname;
        const snapshot = page(`http://app.test${path}`, [
          node({
            nodeId: "root",
            role: "RootWebArea",
            name: path,
            childIds: path === "/" ? children.map((child) => child.nodeId) : [],
          }),
          ...(path === "/" ? children : []),
        ]);
        return {
          snapshot,
          refs: {
            byNode: new Map(snapshot.nodes.map((n) => [n.nodeId, { ref: `r_${n.nodeId}` }])),
          },
        };
      },
      act: async (request: { ref: string }) => {
        clicked.push(request.ref);
        return { ok: true, url: "http://app.test/" };
      },
    } as unknown as Substrate;

    const result = await discoverDom({
      site: "app",
      url: "http://app.test/",
      substrate,
    });

    expect(clicked).toEqual([]);
    expect(result.surface.map((action) => `${action.kind} ${action.name}`)).toEqual([
      "link [icon: settings]",
      "button [icon: trash]",
    ]);
    const open = result.proposals.find((proposal) => proposal.trigger?.name === "[icon: settings]");
    expect(open?.op.summary).toBe("Open [icon: settings].");
  });
});

describe("prefixed ids", () => {
  it("turns /p/p_101 and /p/p_102 into one state", async () => {
    const shell = (path: string, links: string[]): Snapshot =>
      page(`http://app.test${path}`, [
        node({
          nodeId: "root",
          role: "RootWebArea",
          name: path,
          childIds: links.map((l) => `l${l}`),
        }),
        ...links.map((href) =>
          node({ nodeId: `l${href}`, role: "link", name: href, attributes: { href } }),
        ),
      ]);
    const substrate = {
      goto: async (url: string) => {
        const path = new URL(url).pathname;
        return {
          snapshot: shell(path, path === "/" ? ["/p/p_101", "/p/p_102"] : []),
          refs: undefined,
        };
      },
    } as unknown as Substrate;

    const result = await discoverDom({ site: "app", url: "http://app.test/", substrate });
    expect(result.states.map((state) => state.id).sort()).toEqual(["home", "p"]);
  });
});

describe("state marks", () => {
  const pageWith = (path: string, heading: string, links: string[] = []): Snapshot =>
    page(`http://app.test${path}`, [
      node({
        nodeId: "root",
        role: "RootWebArea",
        name: heading,
        childIds: ["h", ...links.map((href) => `l${href}`)],
      }),
      node({ nodeId: "h", role: "heading", name: heading, properties: { level: 1 } }),
      ...links.map((href) =>
        node({ nodeId: `l${href}`, role: "link", name: href, attributes: { href } }),
      ),
    ]);
  const crawl = (pages: Record<string, Snapshot>) =>
    discoverDom({
      site: "app",
      url: "http://app.test/titles",
      substrate: {
        goto: async (url: string) => {
          const snapshot = pages[new URL(url).pathname] as Snapshot;
          return {
            snapshot,
            refs: {
              byNode: new Map(snapshot.nodes.map((n) => [n.nodeId, { ref: `r_${n.nodeId}` }])),
            },
          };
        },
      } as unknown as Substrate,
    });

  it("marks a state with its heading, dropping one that names the record", async () => {
    const result = await crawl({
      "/titles": pageWith("/titles", "Titles", ["/titles/1", "/titles/2"]),
      "/titles/1": pageWith("/titles/1", "Title 1"),
      "/titles/2": pageWith("/titles/2", "Title 2"),
    });

    expect(result.states.find((state) => state.id === "titles")?.marks).toEqual([
      { role: "heading", name: "Titles" },
    ]);
    // Two records, two headings: neither proves the state, so neither is a mark.
    expect(result.states.find((state) => state.url === "/titles/:id")?.marks).toEqual([]);
  });

  it("does not mark a record page from a single visit", async () => {
    const result = await crawl({
      "/titles": pageWith("/titles", "Titles", ["/titles/1"]),
      "/titles/1": pageWith("/titles/1", "Title 1"),
    });
    expect(result.states.find((state) => state.url === "/titles/:id")?.marks).toEqual([]);
  });

  it("drops a link op whose target only rendered as an error page", async () => {
    const result = await crawl({
      "/titles": pageWith("/titles", "Titles", ["/old"]),
      "/old": pageWith("/old", "404 - Page not found"),
    });
    expect(result.proposals.map((proposal) => proposal.op.name)).not.toContain("open_old");
    expect(result.tasks.map((task) => task.message).join("\n")).toContain(
      "rendered as an error page",
    );
  });

  it("does not take a heading that only mentions an error code for an error page", async () => {
    const result = await crawl({
      "/titles": pageWith("/titles", "Order #404", ["/titles/9"]),
      "/titles/9": pageWith("/titles/9", "Order 9"),
    });
    expect(result.tasks.some((task) => task.message.includes("error page"))).toBe(false);
  });

  it("maps nothing from an error page and says why", async () => {
    const result = await crawl({
      "/titles": pageWith("/titles", "Page not found", ["/"]),
    });

    expect(result.proposals).toEqual([]);
    expect(result.tasks[0]?.message).toContain("looks like an error page");
  });
});

describe("record routes", () => {
  type Page = { heading: string; links?: string[]; buttons?: string[]; disabled?: string[] };
  const build = (path: string, spec: Page): Snapshot => {
    const links = spec.links ?? [];
    const buttons = spec.buttons ?? [];
    return page(`http://app.test${path}`, [
      node({
        nodeId: "root",
        role: "RootWebArea",
        name: spec.heading,
        childIds: ["h", ...links.map((href) => `l${href}`), ...buttons.map((name) => `b${name}`)],
      }),
      node({ nodeId: "h", role: "heading", name: spec.heading, properties: { level: 1 } }),
      ...links.map((href) =>
        node({ nodeId: `l${href}`, role: "link", name: `Go ${href}`, attributes: { href } }),
      ),
      ...buttons.map((name) =>
        node({
          nodeId: `b${name}`,
          role: "button",
          name,
          ...(spec.disabled?.includes(name) === true ? { properties: { disabled: true } } : {}),
        }),
      ),
    ]);
  };
  const crawl = (pages: Record<string, Page>, maxPages = 20) =>
    discoverDom({
      site: "wiki",
      url: "http://app.test/",
      maxPages,
      substrate: {
        goto: async (url: string) => {
          const path = new URL(url).pathname;
          const spec = pages[path] ?? { heading: "Missing" };
          return { snapshot: build(path, spec), refs: undefined };
        },
      } as unknown as Substrate,
    });

  const slugs = ["concepts-cap-theorem", "inbox-read-the-calvin-paper", "notes-raft-log"];

  it("folds three record pages into one /page/:slug state and one open_page op", async () => {
    const result = await crawl({
      "/": { heading: "Wiki", links: [...slugs.map((s) => `/page/${s}`), "/settings", "/about"] },
      ...Object.fromEntries(
        slugs.map((s) => [`/page/${s}`, { heading: s, buttons: ["Edit"] } satisfies Page]),
      ),
      "/settings": { heading: "Settings" },
      "/about": { heading: "About" },
    });

    const ids = result.states.map((state) => state.id).sort();
    expect(ids).toEqual(["about", "home", "page", "settings"]);
    expect(result.states.find((state) => state.id === "page")?.url).toBe("/page/:slug");
    // Three records with three headings: none of them proves the page.
    expect(result.states.find((state) => state.id === "page")?.marks).toEqual([]);

    const names = result.proposals.map((proposal) => proposal.op.name);
    expect(names.filter((name) => name.startsWith("open_page"))).toEqual(["open_page"]);
    expect(names).toEqual(expect.arrayContaining(["open_settings", "open_about"]));

    const open = result.proposals.find((proposal) => proposal.op.name === "open_page");
    expect(open?.op).toMatchObject({
      effect: "read",
      from: ["home"],
      to: ["page"],
      params: { required: ["slug"], properties: { slug: { type: "string" } } },
      impls: [{ tier: "url", route: "/page/{slug}" }],
    });
    expect(open?.op.context?.control).toBeUndefined();
    expect(open?.sample_params).toEqual(slugs.map((slug) => ({ slug })));
    expect(result.collapsed).toEqual([
      {
        state: "page",
        pattern: "/page/:slug",
        param: "slug",
        instances: slugs.map((s) => `page_${s.replace(/-/g, "_")}`),
        op: "open_page",
      },
    ]);

    // One Edit button on the record page, not one per record.
    expect(
      result.surface.filter((action) => action.kind === "button" && action.name === "Edit"),
    ).toEqual([expect.objectContaining({ page: "page" })]);
    expect(result.surface.filter((action) => action.target === "page")).toHaveLength(1);
    expect(result.pages.sort()).toEqual(["about", "home", "page", "settings"]);
  });

  it("keeps two record pages apart: below the threshold they may be hand-made", async () => {
    const result = await crawl({
      "/": { heading: "Wiki", links: slugs.slice(0, 2).map((s) => `/page/${s}`) },
      ...Object.fromEntries(slugs.map((s) => [`/page/${s}`, { heading: s } satisfies Page])),
    });
    expect(result.states.some((state) => state.url === "/page/:slug")).toBe(false);
    expect(result.collapsed).toBeUndefined();
  });

  it("keeps single-word sections and top-level pages as their own states", async () => {
    const result = await crawl({
      "/": {
        heading: "Home",
        links: [
          "/settings/profile",
          "/settings/billing",
          "/settings/team",
          "/about-us",
          "/terms-of-use",
          "/privacy-policy",
        ],
      },
    });
    const urls = result.states.map((state) => state.url).sort();
    expect(urls).toEqual([
      "/",
      "/about-us",
      "/privacy-policy",
      "/settings/billing",
      "/settings/profile",
      "/settings/team",
      "/terms-of-use",
    ]);
  });

  it("folds record pages under a parametrised parent, naming the new parameter apart", async () => {
    const result = await crawl({
      "/": { heading: "Home", links: slugs.map((s) => `/orgs/42/docs/${s}`) },
    });
    const state = result.states.find((candidate) => candidate.url?.endsWith(":slug"));
    expect(state?.url).toBe("/orgs/:id/docs/:slug");
    const open = result.proposals.find((proposal) => proposal.op.to.includes(state?.id ?? ""));
    expect(open?.op.impls[0]).toMatchObject({ route: "/orgs/{id}/docs/{slug}" });
    expect(open?.op.params.required).toEqual(["id", "slug"]);
    expect(open?.sample_params?.[0]).toEqual({ id: "42", slug: slugs[0] });
  });

  it("keeps the marks every visited record shares", async () => {
    const pages: Record<string, Page> = {
      "/": { heading: "Wiki", links: slugs.map((s) => `/page/${s}`) },
    };
    for (const s of slugs) pages[`/page/${s}`] = { heading: "Wiki page" };
    const result = await crawl(pages);
    expect(result.states.find((state) => state.id === "page")?.marks).toEqual([
      { role: "heading", name: "Wiki page" },
    ]);
  });
});

describe("record routes on a map update", () => {
  it("proposes the parametrised op even when the older map reserved each record", async () => {
    const slugs = ["concepts-cap-theorem", "inbox-read-the-calvin-paper", "notes-raft-log"];
    const result = await discoverDom({
      site: "wiki",
      url: "http://app.test/",
      reserved: {
        names: slugs.map((s) => `open_page_${s.replace(/-/g, "_")}`),
        linkTargets: slugs.map((s) => `page_${s.replace(/-/g, "_")}`),
      },
      substrate: {
        goto: async (url: string) => {
          const path = new URL(url).pathname;
          const links = path === "/" ? slugs.map((s) => `/page/${s}`) : [];
          return {
            snapshot: page(`http://app.test${path}`, [
              node({
                nodeId: "root",
                role: "RootWebArea",
                name: path,
                childIds: links.map((href) => `l${href}`),
              }),
              ...links.map((href) =>
                node({ nodeId: `l${href}`, role: "link", name: href, attributes: { href } }),
              ),
            ]),
            refs: undefined,
          };
        },
      } as unknown as Substrate,
    });

    const open = result.proposals.find((proposal) => proposal.op.name === "open_page");
    expect(open?.op.impls[0]).toMatchObject({ route: "/page/{slug}" });
    expect(open?.sample_params).toHaveLength(3);
    expect(result.collapsed?.[0]?.op).toBe("open_page");
  });
});

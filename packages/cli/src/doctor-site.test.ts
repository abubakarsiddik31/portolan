import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SemanticNode, SubstrateView } from "@abubakarsiddiik/substrate";
import { afterEach, describe, expect, it } from "vitest";

import { runSiteDoctor, type SiteDoctorInput, type SiteLoad } from "./doctor-site.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function node(nodeId: string, role: string, name: string, extra: Partial<SemanticNode> = {}) {
  return {
    nodeId,
    role,
    name,
    ignored: false,
    visible: true,
    backendNodeId: Number(nodeId),
    bounds: { x: 0, y: 0, width: 80, height: 20 },
    properties: {},
    childIds: [],
    ...extra,
  } as SemanticNode;
}

function view(url: string, nodes: SemanticNode[], extra: Partial<SubstrateView> = {}) {
  return {
    snapshot: { doc: 1, v: 1, url, title: "App", nodes, clickable: 4 },
    refs: { byNode: new Map(), byRef: new Map() },
    ...extra,
  } as SubstrateView;
}

const DASHBOARD = view("http://app.test/titles", [
  node("1", "RootWebArea", "App"),
  node("2", "button", "New Title"),
  node("3", "link", "Settings"),
]);

/** A project with a policy, a session, and (unless `recipe` is false) a recipe beside it. */
function project(options: { recipe?: object | false; session?: object } = {}): SiteDoctorInput {
  const dir = mkdtempSync(join(tmpdir(), "portolan-doctor-site-"));
  dirs.push(dir);
  const policies = join(dir, "policies");
  mkdirSync(policies);
  writeFileSync(join(policies, "app.json"), JSON.stringify({ site: "app", allow: ["app.test"] }));
  const storageState = join(dir, "auth.json");
  writeFileSync(storageState, JSON.stringify(options.session ?? { cookies: [], origins: [] }));
  if (options.recipe !== false) {
    writeFileSync(
      `${storageState}.recipe.json`,
      JSON.stringify(
        options.recipe ?? {
          url: "http://app.test/sign-in",
          fills: [{ name: "Email", env: "APP_USER" }],
        },
      ),
    );
  }
  return { site: "app", baseUrl: "http://app.test", storageState, policiesDir: policies };
}

const loaded =
  (load: Partial<SiteLoad> & Pick<SiteLoad, "view">) => async (): Promise<SiteLoad> => ({
    apiCalls: [],
    ...load,
  });

describe("doctor --site", () => {
  it("signs in twice, loads the app signed in, and says what to run next", async () => {
    const refreshes: string[] = [];
    const report = await runSiteDoctor(project(), {
      refresh: async (input) => {
        refreshes.push(input.out);
        return { out: input.out };
      },
      load: loaded({ view: DASHBOARD, apiCalls: ["http://app.test/api/v1/titles"] }),
    });

    expect(refreshes).toHaveLength(2);
    expect(report.ok).toBe(true);
    expect(Object.fromEntries(report.checks.map((check) => [check.name, check.status]))).toEqual({
      "base-url": "ok",
      "sign-in": "ok",
      session: "ok",
      page: "ok",
      egress: "ok",
    });
    expect(report.checks.find((check) => check.name === "page")?.detail).toBe(
      "/titles: 2 controls, 4 clickable elements in the DOM",
    );
    expect(report.next).toBe("portolan map build --url http://app.test --verify --publish");

    const flagged = await runSiteDoctor(
      { ...project(), buildFlags: ["--site", "app"] },
      { refresh: async (input) => ({ out: input.out }), load: loaded({ view: DASHBOARD }) },
    );
    expect(flagged.next).toBe(
      "portolan map build --site app --url http://app.test --verify --publish",
    );
  });

  it("fails when the recipe signs in once but not twice, before loading the app", async () => {
    let calls = 0;
    let loads = 0;
    const report = await runSiteDoctor(project(), {
      refresh: async (input) => {
        calls += 1;
        if (calls === 2) throw new Error("the sign-in form never appeared");
        return { out: input.out };
      },
      load: async () => {
        loads += 1;
        return { view: DASHBOARD, apiCalls: [] };
      },
    });

    expect(report.ok).toBe(false);
    expect(report.next).toBeUndefined();
    expect(loads).toBe(0);
    expect(report.checks.at(-1)).toMatchObject({
      name: "sign-in",
      status: "fail",
      detail: "the recipe signed in once, not twice: the sign-in form never appeared",
    });
  });

  it("fails when the app lands on its sign-in page", async () => {
    const signIn = view("http://app.test/sign-in", [
      node("1", "RootWebArea", "App"),
      node("2", "textbox", "Password", { attributes: { type: "password" } }),
      node("3", "button", "Sign In"),
    ]);
    const report = await runSiteDoctor(project({ recipe: false }), {
      load: loaded({ view: signIn }),
    });

    const page = report.checks.find((check) => check.name === "page");
    expect(page).toMatchObject({ status: "fail", detail: "landed on /sign-in, the sign-in page" });
    expect(page?.fix).toContain("init --login");
    // A session with no recipe cannot sign in again.
    expect(report.checks.find((check) => check.name === "sign-in")?.status).toBe("warn");
  });

  it("warns on a page still loading, controls read from the DOM, and blocked hosts", async () => {
    const loading = await runSiteDoctor(project(), {
      refresh: async (input) => ({ out: input.out }),
      load: loaded({
        view: view("http://app.test/", [node("1", "button", "Menu")], {
          unsettled: { pending: ["http://app.test/api/slow"] },
        }),
        apiCalls: [
          "https://api.other.test/v1/me",
          "https://cdn.other.test/x.js",
          // No host a policy could allow.
          "about:blank",
          "data:text/plain,hi",
        ],
      }),
    });
    expect(loading.ok).toBe(true);
    expect(loading.checks.find((check) => check.name === "page")?.detail).toContain(
      "waiting on /api/slow",
    );
    expect(loading.checks.find((check) => check.name === "egress")).toMatchObject({
      status: "warn",
      fix: "portolan policy allow --site app api.other.test cdn.other.test",
    });

    const dom = view("http://app.test/", [node("1", "button", "Menu", { dom: true })]);
    dom.snapshot.domFallback = "aria-hidden on #root";
    const fallback = await runSiteDoctor(project(), {
      refresh: async (input) => ({ out: input.out }),
      load: loaded({ view: dom }),
    });
    expect(fallback.checks.find((check) => check.name === "page")).toMatchObject({
      status: "warn",
      detail:
        "/: 1 control, 4 clickable elements in the DOM; controls read from the DOM (aria-hidden on #root)",
    });
  });

  it("warns that a rotating session is one process at a time", async () => {
    const report = await runSiteDoctor(
      project({ recipe: { url: "http://app.test/sign-in", script: "x.js", rotating: true } }),
      { refresh: async (input) => ({ out: input.out }), load: loaded({ view: DASHBOARD }) },
    );
    expect(report.checks.find((check) => check.name === "session")).toMatchObject({
      status: "warn",
      detail: "no readable expiry; the app rotates its refresh token on every use",
    });
  });

  it("fails without a baseUrl, and on a recipe that is not JSON", async () => {
    const none = await runSiteDoctor({ site: "app", policiesDir: "policies" });
    expect(none.checks).toEqual([
      expect.objectContaining({
        name: "base-url",
        status: "fail",
        fix: "portolan init --url <app url>",
      }),
    ]);

    const input = project();
    writeFileSync(`${input.storageState}.recipe.json`, "{not json");
    const broken = await runSiteDoctor(input, { load: loaded({ view: DASHBOARD }) });
    expect(broken.ok).toBe(false);
    expect(broken.checks.at(-1)?.detail).toContain("is not valid JSON");
  });
});

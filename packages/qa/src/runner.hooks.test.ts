import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ActResult, SemanticNode, Snapshot } from "@abubakarsiddiik/substrate";
import { buildRefMap } from "@abubakarsiddiik/substrate";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { type FixtureApp, startFixtureApp } from "./api/app.testkit.js";
import { runCases } from "./runner.js";
import { parseCase, type QaCase } from "./spec.js";
import type { QaSubstrate, QaView } from "./types.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

/** A page with one heading; every action succeeds. */
class Page implements QaSubstrate {
  url = "about:blank";
  readonly nodes: SemanticNode[] = [
    {
      nodeId: "n1",
      role: "heading",
      name: "Inbox",
      backendNodeId: 1,
      ignored: false,
      visible: true,
      properties: {},
      childIds: [],
    },
  ];

  state(): QaView {
    const snapshot: Snapshot = { doc: 1, v: 1, url: this.url, title: "App", nodes: this.nodes };
    return { snapshot, refs: buildRefMap(this.nodes, 1) };
  }
  view(): Promise<QaView> {
    return Promise.resolve(this.state());
  }
  goto(url: string): Promise<QaView> {
    this.url = url;
    return Promise.resolve(this.state());
  }
  act(): Promise<ActResult> {
    return Promise.resolve({
      ok: true,
      doc: 1,
      v: 1,
      url: this.url,
      title: "App",
      effects: [],
      delta: { navigation: false, entries: [] },
    });
  }
  read(): Promise<{ text: string }> {
    return Promise.resolve({ text: "INBOX\n3 NOTES" });
  }
  screenshot(): Promise<Uint8Array> {
    return Promise.resolve(PNG);
  }
}

let app: FixtureApp;
beforeAll(async () => {
  app = await startFixtureApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  app.requests.length = 0;
});

function browserCase(overrides: Record<string, unknown> = {}): QaCase {
  return parseCase({
    schema: 1,
    id: "inbox/open",
    title: "Open the inbox",
    suite: "inbox",
    effect: "read",
    steps: [{ goto: "/inbox" }],
    expect: [{ visible: { role: "heading", name: "Inbox" } }],
    ...overrides,
  });
}

function run(spec: QaCase, extra: Partial<Parameters<typeof runCases>[0]> = {}) {
  return runCases({
    baseUrl: app.baseUrl,
    cases: [spec],
    trusted: [spec.id],
    evidence: "none",
    timeoutMs: 200,
    createSubstrate: () => new Page(),
    ...extra,
  });
}

describe("suite hooks (#230)", () => {
  it("sends before_each and after_each around the case", async () => {
    const outcome = await run(browserCase(), {
      hooks: {
        before_each: [{ request: { method: "GET", path: "/echo", query: { reset: "before" } } }],
        after_each: [{ request: { method: "GET", path: "/echo", query: { reset: "after" } } }],
      },
    });

    expect(outcome.results[0]?.status).toBe("pass");
    expect(app.requests.map((request) => request.url)).toEqual([
      "/echo?reset=before",
      "/echo?reset=after",
    ]);
  });

  it("does not run the case when before_each fails", async () => {
    const outcome = await run(browserCase(), {
      hooks: { before_each: [{ request: { method: "GET", path: "/me" } }] },
    });

    expect(outcome.results[0]).toMatchObject({
      status: "error",
      fail_code: "precondition_failed",
    });
    expect(outcome.results[0]?.fail_reason).toContain("before_each request failed");
  });
});

describe("request steps in a browser case's setup (#230)", () => {
  it("runs them before the browser steps", async () => {
    const outcome = await run(
      browserCase({
        setup: [{ request: { method: "GET", path: "/echo", query: { seed: "1" } } }],
      }),
    );

    expect(outcome.results[0]?.status).toBe("pass");
    expect(app.requests.map((request) => request.url)).toEqual(["/echo?seed=1"]);
  });

  it("are still refused in a browser case's steps", () => {
    expect(() =>
      browserCase({ steps: [{ request: { method: "GET", path: "/echo" } }] }),
    ).toThrowError(/a request step needs mode/);
  });
});

describe("screenshot step and normalized text (#229, #220)", () => {
  it("saves a named PNG into the run's evidence folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "portolan-qa-shot-"));
    const outcome = await run(
      browserCase({
        steps: [{ goto: "/inbox" }, { do: "screenshot", name: "inbox-mobile" }],
        viewport: { width: 390, height: 844, is_mobile: true },
      }),
      { evidenceRoot: root, runId: "r1" },
    );

    const path = outcome.results[0]?.screenshots?.[0];
    expect(outcome.results[0]?.status).toBe("pass");
    expect(path).toBe(
      join(root, "r1", "inbox__open", "attempt-1", "screenshots", "inbox-mobile.png"),
    );
    expect(path !== undefined && existsSync(path)).toBe(true);
    expect(path === undefined ? undefined : [...readFileSync(path)]).toEqual([...PNG]);
  });

  it("passes the case's viewport to the browser it opens", async () => {
    const seen: unknown[] = [];
    await run(browserCase({ viewport: { width: 390, height: 844 } }), {
      createSubstrate: (input) => {
        seen.push(input.viewport);
        return new Page();
      },
    });
    expect(seen).toEqual([{ width: 390, height: 844 }]);
  });

  it("matches upper-cased, block-split text with normalize", async () => {
    const outcome = await run(
      browserCase({
        steps: [
          { goto: "/inbox" },
          { await: "text", contains: "inbox 3 notes", normalize: "text" },
        ],
      }),
    );
    expect(outcome.results[0]?.status).toBe("pass");
  });
});

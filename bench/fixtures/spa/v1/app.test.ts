import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  emptyReason,
  findChrome,
  PlaywrightEngine,
  rankAffordances,
  Substrate,
  type SubstrateView,
} from "@abubakarsiddiik/substrate";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildSpaApp, SPA_EMAIL, SPA_PASSWORD, type SpaState } from "./app.js";

const CHROME = findChrome();
const ENABLED =
  CHROME !== undefined && (process.env.CI !== "true" || process.env.PORTOLAN_BROWSER_TESTS === "1");

async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

function names(view: SubstrateView): string[] {
  return rankAffordances(view.snapshot.nodes).affordances.map((item) => item.name);
}

function refFor(view: SubstrateView, role: string, name: string): string {
  const node = view.snapshot.nodes.find(
    (candidate) => candidate.role === role && candidate.visible && candidate.name === name,
  );
  const ref = node === undefined ? undefined : view.refs.byNode.get(node.nodeId)?.ref;
  if (ref === undefined) throw new Error(`no ${role} "${name}" on ${view.snapshot.url}`);
  return ref;
}

async function signIn(substrate: Substrate, base: string): Promise<void> {
  let view = await substrate.goto(`${base}/sign-in`);
  await substrate.act({ ref: refFor(view, "textbox", "Email"), do: "fill", value: SPA_EMAIL });
  view = substrate.state() ?? view;
  await substrate.act({
    ref: refFor(view, "textbox", "Password"),
    do: "fill",
    value: SPA_PASSWORD,
  });
  view = substrate.state() ?? view;
  await substrate.act({ ref: refFor(view, "button", "Sign In"), do: "click" });
}

describe.skipIf(!ENABLED)("settle on a signed-in SPA (#196)", () => {
  let app: (FastifyInstance & { spa: SpaState }) | undefined;
  let base = "";
  let slow: Server | undefined;
  const engines: PlaywrightEngine[] = [];

  const open = async (options: { readOnly?: boolean } = {}) => {
    const engine = await PlaywrightEngine.launch({
      executablePath: CHROME as string,
      ...(options.readOnly === true ? { readOnly: true } : {}),
    });
    engines.push(engine);
    return { engine, substrate: new Substrate(engine) };
  };

  beforeAll(async () => {
    // A script on another host (another port is another host) that never
    // finishes: a third-party tag, not the page's own data.
    slow = createServer(() => {});
    await new Promise<void>((resolve) => slow?.listen(0, "127.0.0.1", resolve));
    const slowAddress = slow.address() as AddressInfo;
    app = await buildSpaApp({ thirdParty: `http://127.0.0.1:${slowAddress.port}/slow.js` });
    base = `http://127.0.0.1:${await listen(app)}`;
  }, 30_000);

  afterAll(async () => {
    for (const engine of engines) await engine.close();
    await app?.close();
    slow?.closeAllConnections();
    slow?.close();
  });

  it("finds the sign-in form an SPA renders after a config call", async () => {
    const { substrate } = await open();
    const view = await substrate.goto(`${base}/sign-in`);
    const fields = view.snapshot.nodes.filter((node) => node.role === "textbox" && node.visible);
    expect(fields.map((node) => node.name)).toEqual(["Email", "Password"]);
  }, 30_000);

  it("captures the page after the refresh and the list, not the spinner", async () => {
    const { substrate } = await open();
    await signIn(substrate, base);

    const started = Date.now();
    const view = await substrate.goto(`${base}/titles`);
    const elapsed = Date.now() - started;

    expect(view.unsettled).toBeUndefined();
    const seen = names(view);
    for (const name of ["Titles", "New Title", "Draft", "Clear filters", "Next"]) {
      expect(seen).toContain(name);
    }
    for (let index = 1; index <= 6; index += 1) {
      expect(seen).toContain(`Actions for Title ${index}`);
    }
    // A poll, a long poll, an event stream and a third-party script that never
    // finishes are all running; none of them may hold the capture to its budget.
    expect(elapsed).toBeLessThan(7_500);
  }, 30_000);

  it("waits for the table to reload after a filter click", async () => {
    const { substrate } = await open();
    await signIn(substrate, base);
    const view = await substrate.goto(`${base}/titles`);

    const result = await substrate.act({ ref: refFor(view, "button", "Draft"), do: "click" });
    expect(result.ok).toBe(true);

    const after = substrate.state();
    const links = (after?.snapshot.nodes ?? [])
      .filter((node) => node.role === "link" && node.name.startsWith("Title "))
      .map((node) => node.name);
    expect(links).toEqual(["Title 1", "Title 4"]);
  }, 30_000);

  it("waits for the list on every visit, not only the first", async () => {
    const { substrate } = await open();
    await signIn(substrate, base);
    for (let visit = 0; visit < 3; visit += 1) {
      const view = await substrate.goto(`${base}/titles`);
      expect(names(view), `visit ${visit + 1}`).toContain("Actions for Title 6");
    }
  }, 60_000);

  it("is not held by a poll that answers slowly", async () => {
    // A 1s poll that takes 400ms never leaves a 750ms gap; it must not count.
    const polling = await buildSpaApp({ pollDelayMs: 400, longPoll: false, sse: false });
    await polling.listen({ port: 0, host: "127.0.0.1" });
    try {
      const address = polling.server.address() as AddressInfo;
      const pollingBase = `http://127.0.0.1:${address.port}`;
      const { substrate } = await open();
      await signIn(substrate, pollingBase);

      const view = await substrate.goto(`${pollingBase}/titles`);
      expect(view.unsettled).toBeUndefined();
      expect(names(view)).toContain("Actions for Title 6");

      const started = Date.now();
      const result = await substrate.act({ ref: refFor(view, "button", "Draft"), do: "click" });
      expect(result.ok).toBe(true);
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      await polling.close();
    }
  }, 60_000);

  it("is not held by a request the browser refused", async () => {
    // Read-only aborts the refresh POST, so the page never gets past its
    // spinner. The aborted request must leave the pending set, or every
    // capture after it would run to the settle budget.
    const { substrate } = await open({ readOnly: true });
    const started = Date.now();
    const view = await substrate.goto(`${base}/titles`);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(view.unsettled).toBeUndefined();
    expect(emptyReason(view)?.code).toBe("no_controls");
  }, 30_000);

  it("refuses the write a click sends, but not the page's own token refresh", async () => {
    const engine = await PlaywrightEngine.launch({
      executablePath: CHROME as string,
      readOnly: "actions",
    });
    engines.push(engine);
    const substrate = new Substrate(engine);
    await signIn(substrate, base);
    const writesBefore = app?.spa.writes.length ?? 0;

    // The refresh POST on load goes through, so the page renders.
    const view = await substrate.goto(`${base}/titles`);
    expect(names(view)).toContain("New Title");
    substrate.blockedWrites();

    await substrate.act({ ref: refFor(view, "button", "New Title"), do: "click" });
    const refused = substrate.blockedWrites();
    expect(refused.map((write) => `${write.method} ${new URL(write.url).pathname}`)).toEqual([
      "POST /api/v1/titles",
    ]);
    expect(app?.spa.writes.length).toBe(writesBefore);

    // An opted-in control pauses the guard: the same click now writes.
    substrate.allowWrites(true);
    const again = substrate.state() ?? view;
    await substrate.act({ ref: refFor(again, "button", "New Title"), do: "click" });
    expect(app?.spa.writes.length).toBe(writesBefore + 1);
    substrate.allowWrites(false);
  }, 60_000);

  it("keeps a working session when it closes while a token refresh is in flight", async () => {
    const dir = mkdtempSync(join(tmpdir(), "portolan-session-"));
    const file = join(dir, "auth.json");
    const first = await PlaywrightEngine.launch({ executablePath: CHROME as string });
    await signIn(new Substrate(first), base);
    writeFileSync(file, JSON.stringify(await first.storageState()));
    await first.close();

    // Open a page and close at once: its refresh call is still out. Saving
    // before it lands would keep a token the server has already spent.
    const second = await PlaywrightEngine.launch({
      executablePath: CHROME as string,
      storageState: file,
    });
    await second.navigate(`${base}/titles`);
    await second.close();

    const third = await PlaywrightEngine.launch({
      executablePath: CHROME as string,
      storageState: file,
    });
    engines.push(third);
    const view = await new Substrate(third).goto(`${base}/titles`);
    expect(new URL(view.snapshot.url).pathname).toBe("/titles");
    expect(names(view)).toContain("New Title");
  }, 60_000);

  it("waits for a wait-for in the real page, and says when it never shows", async () => {
    const { engine, substrate } = await open();
    await signIn(substrate, base);

    const ready = await substrate.goto(`${base}/titles`, { waitFor: "text=Title 6" });
    expect(ready.unsettled).toBeUndefined();
    expect(names(ready)).toContain("Actions for Title 6");

    // A CSS selector, through the substrate's own option, on a short budget.
    const strict = new Substrate(engine, { settleBudgetMs: 2_000, waitFor: "#never-rendered" });
    const missing = await strict.goto(`${base}/reviews`);
    expect(missing.unsettled?.waitingFor).toBe("#never-rendered");

    const invalid = new Substrate(engine, { waitFor: "button:has-text(Save)" });
    await expect(invalid.goto(`${base}/titles`)).rejects.toThrow("not a valid CSS selector");
  }, 40_000);

  it("says a signed-out page ended on sign-in", async () => {
    const { substrate } = await open();
    const view = await substrate.goto(`${base}/titles`);
    expect(new URL(view.snapshot.url).pathname).toBe("/sign-in");
    expect(emptyReason(view)?.message).toMatch(/sign-in page/);
  }, 30_000);
});

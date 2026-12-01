import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { findChrome } from "./chrome.js";
import type { Snapshot } from "./engine.js";
import { BrowserHandle, PlaywrightEngine } from "./playwright-engine.js";

const PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Engine test</title></head>
<body>
  <h1>Engine test</h1>
  <label for="q">Search</label>
  <input id="q" name="q" data-testid="search-input">
  <button id="go" onclick="document.getElementById('out').textContent = document.getElementById('q').value">Go</button>
  <label for="size">Size</label>
  <select id="size">
    <option value="s">Small</option>
    <option value="m">Medium</option>
  </select>
  <label><input id="terms" type="checkbox"> I agree</label>
  <div style="display: none"><button>Hidden</button></div>
  <output id="out"></output>
</body>
</html>`;

/** Icon-only controls, images and a canvas, as a real app ships them. */
const VISUAL = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Visual</title></head>
<body>
  <h1>Dashboard</h1>
  <button><svg class="lucide lucide-trash-2" aria-hidden="true"><path d="M0 0h1"/></svg></button>
  <button><i class="fa fa-solid fa-fw fa-pencil" aria-hidden="true"></i></button>
  <button><svg aria-hidden="true"><use href="/sprite.svg#icon-settings"></use></svg></button>
  <button><span class="material-icons" aria-hidden="true">more_vert</span></button>
  <a href="/home"><img src="/static/home.3f2a9c1b.svg" alt="" width="24" height="24"></a>
  <button><svg><title>Close</title></svg></button>
  <button aria-label="Save">S</button>
  <img src="/chart.png" alt="Revenue by month" width="200" height="120">
  <canvas width="200" height="120"></canvas>
  <canvas width="200" height="120" style="display: none"></canvas>
  <div role="img" aria-hidden="true"></div>
  <svg class="MuiChartsSvgLayer-root" aria-hidden="true" width="400" height="200"><g><rect width="10" height="10"/></g></svg>
  <svg role="application" class="recharts-surface" width="400" height="200"><rect width="10" height="10"/></svg>
  <svg role="img" aria-label="Sales" width="400" height="200"></svg>
  <svg width="16" height="16"><path d="M0 0h1"/></svg>
</body>
</html>`;

const CHROME = findChrome();

/**
 * Browser tests run locally, where a usable Chrome is installed. The CI
 * runner exposes a Chrome binary that cannot launch in the container, so the
 * suite is opt-in there with PORTOLAN_BROWSER_TESTS=1.
 */
const ENABLED =
  CHROME !== undefined && (process.env.CI !== "true" || process.env.PORTOLAN_BROWSER_TESTS === "1");

function chromePath(): string {
  if (CHROME === undefined) throw new Error("Chrome is required");
  return CHROME;
}

function target(snapshot: Snapshot, role: string, name: string): number {
  const node = snapshot.nodes.find(
    (candidate) => candidate.role === role && candidate.name === name,
  );

  if (node?.backendNodeId === undefined) {
    throw new Error(`no ${role} named "${name}"`);
  }

  return node.backendNodeId;
}

describe.skipIf(!ENABLED)("playwright engine", () => {
  let server: Server | undefined;
  let baseUrl = "";
  let engine: PlaywrightEngine | undefined;

  function current(): PlaywrightEngine {
    if (engine === undefined) throw new Error("the engine is not running");
    return engine;
  }

  beforeAll(async () => {
    const started = createServer((request, response) => {
      if (request.url === "/") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(PAGE);
        return;
      }
      if (request.url === "/visual") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(VISUAL);
        return;
      }
      response.writeHead(404).end();
    });
    server = started;

    await new Promise<void>((resolve) => {
      started.listen(0, "127.0.0.1", resolve);
    });

    const address = started.address();
    if (address === null || typeof address === "string") {
      throw new Error("the test server did not get a port");
    }
    baseUrl = `http://127.0.0.1:${address.port}/`;

    engine = await PlaywrightEngine.launch({
      executablePath: chromePath(),
      launchArgs: process.env.CI === "true" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [],
    });
  }, 60_000);

  afterAll(async () => {
    if (engine !== undefined) await engine.close();
    await new Promise<void>((resolve) => {
      server?.close(() => resolve());
    });
  });

  it("navigates and reports the title", async () => {
    const result = await current().navigate(baseUrl);

    expect(result.url).toBe(baseUrl);
    expect(result.title).toBe("Engine test");
    expect(result.status).toBe(200);
  });

  it("snapshots the accessibility tree", async () => {
    await current().navigate(baseUrl);
    const snapshot = await current().snapshot();
    const roles = snapshot.nodes.map((node) => node.role);

    expect(roles).toContain("heading");
    expect(roles).toContain("textbox");
    expect(roles).toContain("button");
    expect(roles).toContain("combobox");
    expect(roles).toContain("checkbox");
    expect(target(snapshot, "textbox", "Search")).toBeTypeOf("number");

    const search = snapshot.nodes.find((node) => node.role === "textbox" && node.name === "Search");
    expect(search?.test_id).toBe("search-input");
  });

  it("names icon-only controls from their icons and counts visible canvases", async () => {
    await current().navigate(`${baseUrl}visual`);
    const snapshot = await current().snapshot();
    const controls = snapshot.nodes
      .filter((node) => (node.role === "button" || node.role === "link") && node.visible)
      .map((node) => `${node.role}|${node.name}|${node.icon ?? ""}`);

    expect(controls).toEqual([
      "button||trash",
      "button||pencil",
      "button||settings",
      "button||more vert",
      "link||home",
      // Chrome names these itself; no icon guess is added.
      "button|Close|",
      "button|Save|",
    ]);
    expect(snapshot.canvas).toBe(1);
    // The two chart svgs; not the labeled one (it is an image), the small one,
    // or the icons inside buttons.
    expect(snapshot.svg).toBe(2);

    const png = await current().screenshot();
    expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("merges layout and visibility into the snapshot", async () => {
    await current().navigate(baseUrl);
    const snapshot = await current().snapshot();

    const heading = snapshot.nodes.find(
      (node) => node.role === "heading" && node.name === "Engine test",
    );

    expect(heading?.visible).toBe(true);
    expect(heading?.bounds?.width).toBeGreaterThan(0);
    expect(heading?.bounds?.height).toBeGreaterThan(0);

    const visibleHidden = snapshot.nodes.some(
      (node) => node.role === "button" && node.name === "Hidden" && node.visible,
    );
    expect(visibleHidden).toBe(false);
  });

  it("fills an input and clicks a button", async () => {
    const running = current();
    await running.navigate(baseUrl);
    const snapshot = await running.snapshot();

    await running.dispatch({
      do: "fill",
      backendNodeId: target(snapshot, "textbox", "Search"),
      value: "tee",
    });
    await running.dispatch({
      do: "click",
      backendNodeId: target(snapshot, "button", "Go"),
    });

    await expect(
      running.evaluate<string>("document.getElementById('out').textContent"),
    ).resolves.toBe("tee");
  });

  it("selects an option", async () => {
    const running = current();
    await running.navigate(baseUrl);
    const snapshot = await running.snapshot();

    await running.dispatch({
      do: "select",
      backendNodeId: target(snapshot, "combobox", "Size"),
      value: "m",
    });

    await expect(running.evaluate<string>("document.getElementById('size').value")).resolves.toBe(
      "m",
    );
  });

  it("checks and unchecks a checkbox", async () => {
    const running = current();
    await running.navigate(baseUrl);
    const snapshot = await running.snapshot();
    const box = target(snapshot, "checkbox", "I agree");

    await running.dispatch({ do: "check", backendNodeId: box });
    await expect(
      running.evaluate<boolean>("document.getElementById('terms').checked"),
    ).resolves.toBe(true);

    await running.dispatch({ do: "uncheck", backendNodeId: box });
    await expect(
      running.evaluate<boolean>("document.getElementById('terms').checked"),
    ).resolves.toBe(false);
  });

  it("throws a typed error for a missing node", async () => {
    await expect(current().dispatch({ do: "click", backendNodeId: 999_999 })).rejects.toMatchObject(
      { code: "not_found" },
    );
  });
});

describe.skipIf(!ENABLED)("playwright engine, read-only", () => {
  let server: Server | undefined;
  let baseUrl = "";
  let engine: PlaywrightEngine | undefined;
  const seen: string[] = [];

  beforeAll(async () => {
    const started = createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<!doctype html><title>ro</title><p>ok</p>");
    });
    server = started;
    await new Promise<void>((resolve) => {
      started.listen(0, "127.0.0.1", resolve);
    });
    const address = started.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    baseUrl = `http://127.0.0.1:${address.port}/`;

    engine = await PlaywrightEngine.launch({
      executablePath: chromePath(),
      readOnly: true,
      launchArgs: process.env.CI === "true" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [],
    });
  }, 60_000);

  afterAll(async () => {
    if (engine !== undefined) await engine.close();
    await new Promise<void>((resolve) => {
      server?.close(() => resolve());
    });
  });

  it("lets a GET through and aborts a POST before it reaches the server", async () => {
    if (engine === undefined) throw new Error("the engine is not running");
    await engine.navigate(baseUrl);

    const get = await engine.evaluate<string | number>(
      "fetch('/read').then((r) => r.status).catch(() => 'blocked')",
    );
    const post = await engine.evaluate<string | number>(
      "fetch('/write', { method: 'POST', body: 'x' }).then((r) => r.status).catch(() => 'blocked')",
    );
    const del = await engine.evaluate<string | number>(
      "fetch('/write', { method: 'DELETE' }).then((r) => r.status).catch(() => 'blocked')",
    );

    expect(get).toBe(200);
    expect(post).toBe("blocked");
    expect(del).toBe("blocked");
    expect(seen).toContain("GET /read");
    expect(seen.some((line) => line.startsWith("POST") || line.startsWith("DELETE"))).toBe(false);
  });
});

describe.skipIf(!ENABLED)("playwright engine, shared browser", () => {
  it("opens isolated contexts in one browser and leaves it open when one closes", async () => {
    const handle = await BrowserHandle.launch({ executablePath: chromePath() });

    try {
      const first = await PlaywrightEngine.launch({
        executablePath: chromePath(),
        browser: handle,
      });
      const second = await PlaywrightEngine.launch({
        executablePath: chromePath(),
        browser: handle,
      });

      await first.navigate("data:text/html,<title>one</title>");
      await first.close();

      expect(handle.browser.isConnected()).toBe(true);
      expect((await second.navigate("data:text/html,<title>two</title>")).title).toBe("two");
      await second.close();
    } finally {
      await handle.close();
    }

    expect(handle.browser.isConnected()).toBe(false);
  });
});

describe.skipIf(!ENABLED)("playwright engine, rotating session", () => {
  it("writes a rotated refresh token back so the next session stays signed in", async () => {
    // Each token works once; a load with it signs in and rotates it.
    let issued = "t1";
    const rotating = createServer((request, response) => {
      const sent = /refresh_token=(\w+)/.exec(request.headers.cookie ?? "")?.[1];
      if (sent === issued) {
        issued = `t${Number(issued.slice(1)) + 1}`;
        response.writeHead(200, {
          "content-type": "text/html",
          "set-cookie": `refresh_token=${issued}; Path=/; HttpOnly`,
        });
        response.end("<title>signed in</title>");
        return;
      }
      response.writeHead(200, { "content-type": "text/html" }).end("<title>sign in</title>");
    });
    await new Promise<void>((resolve) => rotating.listen(0, "127.0.0.1", resolve));
    const address = rotating.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const url = `http://127.0.0.1:${address.port}/`;

    const dir = mkdtempSync(join(tmpdir(), "portolan-rotate-"));
    const path = join(dir, "auth.json");
    writeFileSync(
      path,
      JSON.stringify({
        cookies: [
          {
            name: "refresh_token",
            value: "t1",
            domain: "127.0.0.1",
            path: "/",
            expires: -1,
            httpOnly: true,
            secure: false,
            sameSite: "Lax",
          },
        ],
        origins: [],
      }),
    );

    try {
      for (let run = 0; run < 2; run += 1) {
        const engine = await PlaywrightEngine.launch({
          executablePath: chromePath(),
          storageState: path,
          launchArgs: process.env.CI === "true" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [],
        });
        expect((await engine.navigate(url)).title).toBe("signed in");
        await engine.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await new Promise<void>((resolve) => rotating.close(() => resolve()));
    }
  }, 60_000);
});

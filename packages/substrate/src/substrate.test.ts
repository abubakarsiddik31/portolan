import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { findChrome } from "./chrome.js";
import type { Engine } from "./engine.js";
import { EngineError } from "./engine.js";
import { PlaywrightEngine } from "./playwright-engine.js";
import type { BlockedRequest } from "./policy.js";
import type { RefMap } from "./refs.js";
import { Substrate } from "./substrate.js";

const CHROME = findChrome();
const ENABLED =
  CHROME !== undefined && (process.env.CI !== "true" || process.env.PORTOLAN_BROWSER_TESTS === "1");

const HOME = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Substrate test</title></head>
<body>
  <h1>Substrate test</h1>
  <label for="q">Search</label>
  <input id="q" name="q">
  <label for="frozen">Frozen</label>
  <input id="frozen" name="frozen" disabled>
  <label for="vanish">Vanishing</label>
  <input id="vanish" aria-label="Vanishing" oninput="this.value=''">
  <button id="go" onclick="document.getElementById('out').textContent = document.getElementById('q').value">Go</button>
  <button id="fetch" onclick="fetch('/api')">Fetch</button>
  <button id="post" onclick="fetch('/api/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: 'tee' }) })">Post</button>
  <button id="off" disabled>Disabled</button>
  <input id="key" aria-label="Key input" onkeydown="if (event.key === 'Enter') document.getElementById('out').textContent = 'enter:' + this.value">
  <div role="combobox" aria-label="Color" id="combo">Red</div>
  <div role="listbox" id="colors" hidden>
    <div role="option">Red</div>
    <div role="option">Blue</div>
  </div>
  <form>
    <button type="button" id="pick">Pick file</button>
    <input id="resume" type="file" aria-label="Resume file" hidden>
  </form>
  <a href="/download">Download file</a>
  <output id="out"></output>
  <script>
    document.getElementById("combo").addEventListener("click", () => {
      document.getElementById("colors").hidden = false;
    });
    document.getElementById("colors").addEventListener("click", (event) => {
      if (event.target.getAttribute("role") === "option") {
        document.getElementById("combo").textContent = event.target.textContent;
        document.getElementById("colors").hidden = true;
      }
    });
  </script>
  <a href="/done">Submit</a>
</body>
</html>`;

const DONE = `<!doctype html>
<html lang="en"><head><title>Done</title></head><body><h1>Done</h1></body></html>`;

const BLOCKED = `<!doctype html>
<html lang="en">
<head><title>Blocked</title></head>
<body>
  <button id="covered">Covered</button>
  <div role="dialog" aria-label="Cookie banner"
       style="position:fixed;inset:0;background:rgba(0,0,0,.2);display:flex;align-items:center;justify-content:center">
    Accept cookies
  </div>
</body>
</html>`;

/**
 * Hydrates late: the title swaps and a fetched record renders well after
 * domcontentloaded. `goto` must not return before both.
 */
const LATE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Loading</title></head>
<body>
  <h1>Late hydration</h1>
  <div id="record"></div>
  <script>
    setTimeout(() => {
      document.title = "Ready";
      fetch("/api/late")
        .then((r) => r.json())
        .then((data) => {
          document.getElementById("record").textContent = data.name;
        });
    }, 600);
  </script>
</body>
</html>`;

/** A button that fetches and re-renders without navigating. */
const SPA = `<!doctype html>
<html lang="en">
<head><title>SPA</title></head>
<body>
  <h1>SPA</h1>
  <button id="load" onclick="fetch('/api/data').then((r) => r.json()).then((data) => { document.getElementById('row').textContent = data.name; })">Load</button>
  <div id="row"></div>
</body>
</html>`;

function chromePath(): string {
  if (CHROME === undefined) throw new Error("Chrome is required");
  return CHROME;
}

function refFor(refs: RefMap, role: string, name: string): string {
  for (const entry of refs.byRef.values()) {
    if (entry.role === role && entry.name === name) return entry.ref;
  }
  throw new Error(`no ${role} named "${name}"`);
}

describe("substrate act", () => {
  const node = {
    nodeId: "n1",
    role: "button",
    name: "Go",
    backendNodeId: 7,
    ignored: false,
    visible: true,
    bounds: { x: 0, y: 0, width: 10, height: 10 },
    properties: {},
    childIds: [],
  };

  it("treats a vanished DOM node as a stale ref", async () => {
    const engine = {
      navigate: async () => ({ url: "http://127.0.0.1/", title: "", status: null }),
      snapshot: async () => ({
        doc: 1,
        v: 0,
        url: "http://127.0.0.1/",
        title: "",
        nodes: [node],
      }),
      dispatch: async () => {
        throw new EngineError("not_found", "no DOM node with backend id 7");
      },
      evaluate: async () => ({ status: 200, text: "{}", json: {}, url: "http://127.0.0.1/" }),
      close: async () => undefined,
    } as unknown as Engine;

    const substrate = new Substrate(engine);
    const view = await substrate.view();
    const ref = refFor(view.refs, "button", "Go");

    expect(await substrate.act({ ref, do: "click" })).toEqual({
      ok: false,
      code: "stale_ref",
      current_doc: 1,
    });
  });

  it("recovers a ref that reappears in a fresh capture", async () => {
    const docs = [
      // The map the caller's ref was built from.
      { doc: 1, nodes: [node] },
      // An external navigation the substrate never went through.
      { doc: 2, nodes: [{ ...node, nodeId: "n2", name: "Other" }] },
      // The element is back.
      { doc: 3, nodes: [node] },
    ];
    let call = 0;
    const engine = {
      navigate: async () => ({ url: "http://127.0.0.1/", title: "", status: null }),
      snapshot: async () => {
        const current = docs[Math.min(call, docs.length - 1)];
        call += 1;
        return { ...current, v: 0, url: "http://127.0.0.1/", title: "" };
      },
      dispatch: async () => ({
        ok: true,
        doc: 3,
        v: 1,
        url: "http://127.0.0.1/",
        title: "",
        effects: [],
      }),
      evaluate: async () => ({ status: 200, text: "{}", json: {}, url: "http://127.0.0.1/" }),
      close: async () => undefined,
    } as unknown as Engine;

    const substrate = new Substrate(engine, { settleBudgetMs: 50 });
    const first = await substrate.view();
    await substrate.view();
    const stale = refFor(first.refs, "button", "Go");

    expect(await substrate.act({ ref: stale, do: "click" })).toMatchObject({ ok: true });
  });

  it("gives up after one recovery capture", async () => {
    const docs = [
      // The map the caller's ref was built from.
      { doc: 1, nodes: [node] },
      // An external navigation moved the element away.
      { doc: 2, nodes: [{ ...node, nodeId: "n2", name: "Other" }] },
      // It stays gone through the recovery capture.
      { doc: 3, nodes: [{ ...node, nodeId: "n3", name: "Other" }] },
      { doc: 4, nodes: [{ ...node, nodeId: "n4", name: "Other" }] },
    ];
    let call = 0;
    const engine = {
      navigate: async () => ({ url: "http://127.0.0.1/", title: "", status: null }),
      snapshot: async () => {
        const current = docs[Math.min(call, docs.length - 1)];
        call += 1;
        return { ...current, v: 0, url: "http://127.0.0.1/", title: "" };
      },
      dispatch: async () => ({
        ok: true,
        doc: 99,
        v: 1,
        url: "http://127.0.0.1/",
        title: "",
        effects: [],
      }),
      evaluate: async () => ({ status: 200, text: "{}", json: {}, url: "http://127.0.0.1/" }),
      close: async () => undefined,
    } as unknown as Engine;

    const substrate = new Substrate(engine, { settleBudgetMs: 50 });
    const first = await substrate.view();
    await substrate.view();
    const stale = refFor(first.refs, "button", "Go");

    const result = await substrate.act({ ref: stale, do: "click" });

    expect(result).toMatchObject({ ok: false, code: "stale_ref" });
    if (!result.ok && result.code === "stale_ref") {
      expect(result.current_doc).toBeGreaterThan(2);
    }
  });

  it("carries the engine's reason when nothing blocks the action", async () => {
    const engine = {
      navigate: async () => ({ url: "http://127.0.0.1/", title: "", status: null }),
      snapshot: async () => ({
        doc: 1,
        v: 0,
        url: "http://127.0.0.1/",
        title: "",
        nodes: [node],
      }),
      dispatch: async () => {
        throw new EngineError("not_interactive", "node 7 is not focusable", {
          details: { reason: "not_focusable" },
        });
      },
      evaluate: async () => ({ status: 200, text: "{}", json: {}, url: "http://127.0.0.1/" }),
      close: async () => undefined,
    } as unknown as Engine;

    const substrate = new Substrate(engine, { settleBudgetMs: 50 });
    const view = await substrate.view();
    const ref = refFor(view.refs, "button", "Go");

    expect(await substrate.act({ ref, do: "fill", value: "x" })).toEqual({
      ok: false,
      code: "not_interactive",
      reason: "not_focusable",
    });
  });

  it("reports fill_lost when a verified fill never takes", async () => {
    const engine = {
      navigate: async () => ({ url: "http://127.0.0.1/", title: "", status: null }),
      snapshot: async () => ({
        doc: 1,
        v: 0,
        url: "http://127.0.0.1/",
        title: "",
        nodes: [node],
      }),
      dispatch: async () => ({
        ok: true,
        doc: 1,
        v: 1,
        url: "http://127.0.0.1/",
        title: "",
        effects: [],
      }),
      readValue: async () => "",
      evaluate: async () => ({ status: 200, text: "{}", json: {}, url: "http://127.0.0.1/" }),
      close: async () => undefined,
    } as unknown as Engine;

    const substrate = new Substrate(engine, { settleBudgetMs: 50 });
    const view = await substrate.view();
    const ref = refFor(view.refs, "button", "Go");

    const result = await substrate.act({ ref, do: "fill", value: "tee", verify: true });

    expect(result).toMatchObject({ ok: false, code: "fill_lost" });
    if (!result.ok && result.code === "fill_lost") {
      expect(result.message).toContain('button "Go"');
    }
  });

  it("keeps a verified fill that reads back equal", async () => {
    const engine = {
      navigate: async () => ({ url: "http://127.0.0.1/", title: "", status: null }),
      snapshot: async () => ({
        doc: 1,
        v: 0,
        url: "http://127.0.0.1/",
        title: "",
        nodes: [node],
      }),
      dispatch: async () => ({
        ok: true,
        doc: 1,
        v: 1,
        url: "http://127.0.0.1/",
        title: "",
        effects: [],
      }),
      readValue: async () => "tee",
      evaluate: async () => ({ status: 200, text: "{}", json: {}, url: "http://127.0.0.1/" }),
      close: async () => undefined,
    } as unknown as Engine;

    const substrate = new Substrate(engine, { settleBudgetMs: 50 });
    const view = await substrate.view();
    const ref = refFor(view.refs, "button", "Go");

    expect(await substrate.act({ ref, do: "fill", value: "tee", verify: true })).toMatchObject({
      ok: true,
    });
  });
});

describe("substrate lifecycle", () => {
  it("closes the engine", async () => {
    const close = vi.fn(async () => undefined);
    const engine = { close } as unknown as Engine;

    const substrate = new Substrate(engine);
    await substrate.close();

    expect(close).toHaveBeenCalledOnce();
  });
});

describe("substrate read", () => {
  it("captures the page instead of reusing a stale snapshot", async () => {
    let name = "old";
    const engine = {
      navigate: async () => ({ url: "http://x/", title: "", status: null }),
      snapshot: async () => ({
        doc: 1,
        v: 0,
        url: "http://x/",
        title: "",
        nodes: [
          {
            nodeId: "t",
            role: "StaticText",
            name,
            ignored: false,
            visible: true,
            bounds: { x: 0, y: 0, width: 10, height: 10 },
            properties: {},
            childIds: [],
          },
        ],
      }),
      dispatch: async () => ({
        ok: true,
        doc: 1,
        v: 0,
        url: "http://x/",
        title: "",
        effects: [],
      }),
      setFiles: async () => undefined,
      evaluate: async () => ({ status: 200, text: "{}", json: {}, url: "http://x/" }),
      close: async () => undefined,
    } as unknown as Engine;

    const substrate = new Substrate(engine);
    await substrate.view();
    name = "new";

    expect((await substrate.read()).text).toBe("new");
  });
});

describe("substrate fetch redirects", () => {
  function fakeEngine(finalUrl: string): Engine {
    return {
      navigate: async () => ({ url: finalUrl, title: "", status: null }),
      snapshot: async () => ({ doc: 1, v: 0, url: finalUrl, title: "", nodes: [] }),
      dispatch: async () => ({ ok: true, doc: 1, v: 0, url: finalUrl, title: "", effects: [] }),
      evaluate: async () => ({ status: 200, text: "{}", json: {}, url: finalUrl }),
      close: async () => undefined,
    } as unknown as Engine;
  }

  it("refuses a response whose final url is off the allowlist", async () => {
    const events: BlockedRequest[] = [];
    const guarded = new Substrate(fakeEngine("https://evil.test/landing"), {
      policy: { site: "store", allow: ["127.0.0.1"] },
      onBlocked: (event) => events.push(event),
    });

    await expect(guarded.fetch({ method: "GET", url: "http://127.0.0.1/api" })).rejects.toThrow(
      /egress blocked/,
    );
    expect(events[0]).toMatchObject({ reason: "redirect", url: "https://evil.test/landing" });
  });

  it("refuses a hostname that resolves to a private address", async () => {
    const events: BlockedRequest[] = [];
    const guarded = new Substrate(fakeEngine("http://public.test/api"), {
      policy: { site: "store", allow: ["public.test"] },
      onBlocked: (event) => events.push(event),
      resolve: async () => ["127.0.0.1"],
    });

    await expect(guarded.fetch({ method: "GET", url: "http://public.test/api" })).rejects.toThrow(
      /private_address/,
    );
    expect(events[0]?.reason).toBe("private_address");
  });

  it("returns a response whose final url is on the allowlist", async () => {
    const guarded = new Substrate(fakeEngine("http://127.0.0.1/api"), {
      policy: { site: "store", allow: ["127.0.0.1"] },
    });

    await expect(
      guarded.fetch({ method: "GET", url: "http://127.0.0.1/api" }),
    ).resolves.toMatchObject({ status: 200, url: "http://127.0.0.1/api" });
  });
});

describe.skipIf(!ENABLED)("substrate act", () => {
  // Settled acts hold ~750 ms each; the default 5 s test timeout is too
  // tight on CI runners.
  vi.setConfig({ testTimeout: 20_000 });

  let server: Server | undefined;
  let baseUrl = "";
  let engine: PlaywrightEngine | undefined;
  let substrate: Substrate | undefined;

  beforeAll(async () => {
    const started = createServer((request, response) => {
      const url = request.url ?? "/";

      if (url === "/") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(HOME);
        return;
      }
      if (url === "/done") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(DONE);
        return;
      }
      if (url === "/download") {
        response.writeHead(200, {
          "content-type": "text/plain",
          "content-disposition": 'attachment; filename="hello.txt"',
        });
        response.end("hello download");
        return;
      }
      if (url === "/blocked") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(BLOCKED);
        return;
      }
      if (url === "/late") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(LATE);
        return;
      }
      if (url === "/spa") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(SPA);
        return;
      }
      if (url === "/api/late") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"name":"settled record"}');
        return;
      }
      if (url === "/api/data") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"name":"fetched row"}');
        return;
      }
      if (url === "/api") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"ok":true}');
        return;
      }
      if (url === "/api/echo") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"echo":{"q":"tee"}}');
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
    baseUrl = `http://127.0.0.1:${address.port}`;

    engine = await PlaywrightEngine.launch({ executablePath: chromePath() });
    substrate = new Substrate(engine);
  }, 60_000);

  afterAll(async () => {
    if (engine !== undefined) await engine.close();
    await new Promise<void>((resolve) => {
      server?.close(() => resolve());
    });
  });

  function current(): { engine: PlaywrightEngine; substrate: Substrate } {
    if (engine === undefined || substrate === undefined) {
      throw new Error("the substrate is not running");
    }
    return { engine, substrate };
  }

  it("fills and clicks by ref", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const view = await substrate.view();

    const search = refFor(view.refs, "textbox", "Search");
    const go = refFor(view.refs, "button", "Go");

    expect(await substrate.act({ ref: search, do: "fill", value: "tee" })).toMatchObject({
      ok: true,
    });
    expect(await substrate.act({ ref: go, do: "click" })).toMatchObject({ ok: true });

    await expect(
      engine.evaluate<string>("document.getElementById('out').textContent"),
    ).resolves.toBe("tee");
  });

  it("goto settles a late-hydrating page", async () => {
    const { substrate } = current();
    const view = await substrate.goto(`${baseUrl}/late`);

    expect(view.snapshot.title).toBe("Ready");
    const text = await substrate.read();
    expect(text.text).toContain("settled record");
  });

  it("act settles a fetch-and-rerender click", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/spa`);
    const view = await substrate.view();
    const load = refFor(view.refs, "button", "Load");

    const result = await substrate.act({ ref: load, do: "click" });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error("expected a successful act");
    expect(result.effects.some((effect) => effect.kind === "network")).toBe(true);
    const text = await substrate.read();
    expect(text.text).toContain("fetched row");
  });

  it("reports a value effect and a small delta for a fill", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const view = await substrate.view();
    const search = refFor(view.refs, "textbox", "Search");

    const result = await substrate.act({ ref: search, do: "fill", value: "tee" });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error("expected a successful act");
    expect(result.effects).toContainEqual(expect.objectContaining({ kind: "value", value: "tee" }));
    expect(result.delta.navigation).toBe(false);
    expect(result.delta.entries.length / view.snapshot.nodes.length).toBeLessThanOrEqual(0.15);
  });

  it("records a network effect", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const view = await substrate.view();
    const fetchButton = refFor(view.refs, "button", "Fetch");

    const result = await substrate.act({ ref: fetchButton, do: "click" });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error("expected a successful act");
    expect(result.effects).toContainEqual(
      expect.objectContaining({
        kind: "network",
        method: "GET",
        url: expect.stringContaining("/api"),
        status: 200,
        mime_type: "application/json",
        response_body: { ok: true },
      }),
    );
  });

  it("attributes JSON request and response bodies to the action", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const view = await substrate.view();
    const post = refFor(view.refs, "button", "Post");

    const result = await substrate.act({ ref: post, do: "click" });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error("expected a successful act");
    expect(result.effects).toContainEqual(
      expect.objectContaining({
        kind: "network",
        method: "POST",
        url: expect.stringContaining("/api/echo"),
        status: 200,
        mime_type: "application/json",
        request_body: { q: "tee" },
        response_body: { echo: { q: "tee" } },
      }),
    );
  });

  it("waits for a navigation and advances the document", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const before = await substrate.view();
    const submit = refFor(before.refs, "link", "Submit");

    const result = await substrate.act({ ref: submit, do: "click" });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error("expected a successful act");
    expect(result.url).toBe(`${baseUrl}/done`);
    expect(result.doc).toBeGreaterThan(before.snapshot.doc);
    expect(result.effects).toContainEqual(
      expect.objectContaining({ kind: "navigation", to: `${baseUrl}/done` }),
    );
    expect(result.delta.navigation).toBe(true);
    expect(result.delta.entries).toEqual([]);
  });

  it("blocks an off-allowlist fetch and records it", async () => {
    const { engine } = current();
    const events: BlockedRequest[] = [];
    const guarded = new Substrate(engine, {
      policy: { site: "test", allow: ["127.0.0.1"] },
      onBlocked: (event) => events.push(event),
    });

    await engine.navigate(`${baseUrl}/`);

    await expect(guarded.fetch({ method: "GET", url: `${baseUrl}/api` })).resolves.toMatchObject({
      status: 200,
    });
    await expect(
      guarded.fetch({ method: "POST", url: "https://example.com/collect" }),
    ).rejects.toThrow(/egress blocked/);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      url: "https://example.com/collect",
      method: "POST",
      reason: "not_allowed",
    });
  });

  it("reports a stale ref after a navigation", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const before = await substrate.view();
    const go = refFor(before.refs, "button", "Go");

    await engine.navigate(`${baseUrl}/done`);
    await substrate.view();

    expect(await substrate.act({ ref: go, do: "click" })).toMatchObject({
      ok: false,
      code: "stale_ref",
    });
  });

  it("reports a disabled target instead of a blocker", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const view = await substrate.view();
    const off = refFor(view.refs, "button", "Disabled");

    expect(await substrate.act({ ref: off, do: "click" })).toEqual({
      ok: false,
      code: "invalid_request",
      message: 'button "Disabled" is disabled',
    });
  });

  it("focuses the target before a key press", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const view = await substrate.view();
    const key = refFor(view.refs, "textbox", "Key input");

    await substrate.act({ ref: key, do: "fill", value: "abc" });
    await engine.evaluate(
      "document.activeElement instanceof HTMLElement && document.activeElement.blur()",
    );

    expect((await substrate.act({ ref: key, do: "press", key: "Enter" })).ok).toBe(true);
    const out = await engine.evaluate<string>("document.getElementById('out')?.textContent ?? ''");
    expect(out).toBe("enter:abc");
  });

  it("selects an option in a custom combobox", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const view = await substrate.view();
    const combo = refFor(view.refs, "combobox", "Color");

    expect((await substrate.act({ ref: combo, do: "select", value: "Blue" })).ok).toBe(true);
    const value = await engine.evaluate<string>(
      "document.getElementById('combo')?.textContent ?? ''",
    );
    expect(value).toBe("Blue");
  });

  it("sets files through a choose-file button", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const view = await substrate.view();
    const pick = refFor(view.refs, "button", "Pick file");
    const file = join(tmpdir(), "portolan-upload.txt");
    writeFileSync(file, "resume");

    expect((await substrate.act({ ref: pick, do: "click", files: [file] })).ok).toBe(true);
    const count = await engine.evaluate<number>(
      "document.getElementById('resume')?.files?.length ?? 0",
    );
    expect(count).toBe(1);
  });

  it("reads the current value of an input", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const view = await substrate.view();
    const key = refFor(view.refs, "textbox", "Key input");

    await substrate.act({ ref: key, do: "fill", value: "abc" });

    expect((await substrate.read(key)).text).toBe("abc");
  });

  it("reports a typed not_focusable failure for a disabled fill", async () => {
    const { substrate } = current();
    await substrate.goto(`${baseUrl}/`);
    const view = await substrate.state();
    if (view === undefined) throw new Error("no view");
    const frozen = refFor(view.refs, "textbox", "Frozen");

    expect(await substrate.act({ ref: frozen, do: "fill", value: "x" })).toEqual({
      ok: false,
      code: "not_interactive",
      reason: "not_focusable",
    });
  });

  it("verify catches a self-clearing input", async () => {
    const { substrate } = current();
    await substrate.goto(`${baseUrl}/`);
    const view = await substrate.state();
    if (view === undefined) throw new Error("no view");
    const vanish = refFor(view.refs, "textbox", "Vanishing");

    expect(
      await substrate.act({ ref: vanish, do: "fill", value: "x", verify: true }),
    ).toMatchObject({
      ok: false,
      code: "fill_lost",
    });
  });

  it("verify passes when the value reads back equal", async () => {
    const { substrate } = current();
    await substrate.goto(`${baseUrl}/`);
    const view = await substrate.state();
    if (view === undefined) throw new Error("no view");
    const search = refFor(view.refs, "textbox", "Search");

    expect(
      await substrate.act({ ref: search, do: "fill", value: "tee", verify: true }),
    ).toMatchObject({
      ok: true,
    });
  });

  it("captures a download", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const view = await substrate.view();
    const link = refFor(view.refs, "link", "Download file");

    const result = await substrate.act({ ref: link, do: "click" });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected the download click to succeed");
    expect(result.download?.filename).toBe("hello.txt");
    expect(readFileSync(result.download?.path ?? "", "utf8")).toBe("hello download");
  });

  it("reports the blocker when the target is covered", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/blocked`);
    const view = await substrate.view();
    const covered = refFor(view.refs, "button", "Covered");

    const result = await substrate.act({ ref: covered, do: "click" });

    expect(result).toMatchObject({ ok: false, code: "not_interactive" });
    if (result.ok || result.code !== "not_interactive") {
      throw new Error("expected not_interactive");
    }
    expect(result.blocker_ref).toBeDefined();
    expect(result.blocker_ref).not.toBe(covered);
    expect(result.blocker_tag).toBe("DIV");
    expect(result.blocker_text).toContain("Accept cookies");
  });

  it("rejects a fill without a value", async () => {
    const { engine, substrate } = current();
    await engine.navigate(`${baseUrl}/`);
    const view = await substrate.view();
    const search = refFor(view.refs, "textbox", "Search");

    expect(await substrate.act({ ref: search, do: "fill" })).toMatchObject({
      ok: false,
      code: "invalid_request",
    });
  });
});

describe("settle waits on the page's own requests", () => {
  /**
   * A page whose tree and pending requests follow a script: each snapshot
   * advances the clock-free timeline by one step, so a test states exactly
   * what settle sees on every poll.
   */
  function scripted(
    steps: Array<{ names: string[]; pending?: string[] }>,
    url = "https://app.test/titles",
  ) {
    let step = 0;
    const current = () => steps[Math.min(step, steps.length - 1)] ?? { names: [] };
    const engine = {
      navigate: async () => ({ url, title: "", status: null }),
      snapshot: async () => {
        const at = current();
        step += 1;
        return {
          doc: 1,
          v: 0,
          url,
          title: "",
          nodes: at.names.map((name, index) => ({
            nodeId: String(index),
            role: "button",
            name,
            ignored: false,
            visible: true,
            properties: {},
            childIds: [],
          })),
        };
      },
      pending: () =>
        (steps[Math.min(Math.max(0, step - 1), steps.length - 1)]?.pending ?? []).map(
          (pendingUrl) => ({
            url: pendingUrl,
            type: "Fetch",
            ageMs: 0,
          }),
        ),
      dispatch: async () => ({ ok: true, doc: 1, v: 0, url, title: "", effects: [] }),
      evaluate: async () => undefined,
      close: async () => undefined,
    } as unknown as Engine;
    return engine;
  }

  it("does not settle on a spinner while the page's data request is out", async () => {
    const spinner = { names: ["Loading"], pending: ["https://app.test/api/v1/auth/refresh"] };
    const engine = scripted([
      ...Array.from({ length: 5 }, () => spinner),
      { names: ["Loading"] },
      { names: ["New Title", "Draft"] },
    ]);
    const view = await new Substrate(engine, { settleBudgetMs: 8_000 }).settle();
    expect(view.snapshot.nodes.map((node) => node.name)).toEqual(["New Title", "Draft"]);
    expect(view.unsettled).toBeUndefined();
  }, 15_000);

  it("ignores another host's request unless the policy allows it", async () => {
    const tracker = { names: ["New Title"], pending: ["https://tracker.example/t.js"] };
    const unguarded = await new Substrate(scripted([tracker]), { settleBudgetMs: 3_000 }).settle();
    expect(unguarded.unsettled).toBeUndefined();

    const guarded = await new Substrate(scripted([tracker]), {
      settleBudgetMs: 1_500,
      policy: { site: "app", allow: ["app.test", "tracker.example"] },
    }).settle();
    expect(guarded.unsettled?.pending).toEqual(["https://tracker.example/t.js"]);
  }, 15_000);

  it("waits on the same host on another port, and on a sibling subdomain", async () => {
    const dev = { names: ["Loading"], pending: ["http://localhost:8000/api/titles"] };
    const local = await new Substrate(scripted([dev], "http://localhost:5173/titles"), {
      settleBudgetMs: 1_000,
    }).settle();
    expect(local.unsettled?.pending).toEqual(["http://localhost:8000/api/titles"]);

    const api = { names: ["Loading"], pending: ["https://api.example.com/titles"] };
    const sibling = await new Substrate(scripted([api], "https://app.example.com/titles"), {
      settleBudgetMs: 1_000,
    }).settle();
    expect(sibling.unsettled?.pending).toEqual(["https://api.example.com/titles"]);
  }, 15_000);

  it("waits past a quiet page for what a ready page shows, per substrate or per goto", async () => {
    // Quiet with no requests out for 2 s, then the table renders.
    const steps = [
      ...Array.from({ length: 8 }, () => ({ names: ["Loading"] })),
      { names: ["Loading", "Title 1"] },
    ];
    const withTable = (engine: Engine, checks: string[]) => {
      let names: string[] = [];
      const snapshot = engine.snapshot.bind(engine);
      engine.snapshot = async () => {
        const taken = await snapshot();
        names = taken.nodes.map((node) => node.name);
        return taken;
      };
      engine.evaluate = (async (expression: string) => {
        checks.push(expression);
        return expression.includes("Title 1") || expression.includes("table")
          ? names.includes("Title 1")
          : false;
      }) as Engine["evaluate"];
      return engine;
    };

    const checks: string[] = [];
    const ready = await new Substrate(withTable(scripted(steps), checks), {
      settleBudgetMs: 8_000,
      waitFor: "main table",
    }).settle();
    expect(ready.snapshot.nodes.map((node) => node.name)).toContain("Title 1");
    expect(ready.unsettled).toBeUndefined();
    expect(checks[0]).toContain("querySelector");

    // A goto's own waitFor; never shown, so the view says what it waited for.
    const never = await new Substrate(withTable(scripted([{ names: ["Loading"] }]), []), {
      settleBudgetMs: 1_500,
    }).goto("https://app.test/titles", { waitFor: "text=Nothing here" });
    expect(never.unsettled).toEqual({ pending: [], waitingFor: "text=Nothing here" });
  }, 20_000);

  it("rejects a wait-for that is not a CSS selector at once, even on a page that never goes quiet", async () => {
    const engine = scripted([{ names: ["Ready"], pending: ["https://app.test/api/poll"] }]);
    engine.evaluate = (async () => "invalid") as Engine["evaluate"];
    const started = Date.now();
    await expect(
      new Substrate(engine, { settleBudgetMs: 5_000, waitFor: "button:has-text(Save)" }).settle(),
    ).rejects.toThrow('wait for "button:has-text(Save)": not a valid CSS selector');
    expect(Date.now() - started).toBeLessThan(1_000);
  }, 10_000);

  it("keeps a rotated session on a quiet page that never shows the wait-for, and skips it on false", async () => {
    const engine = scripted([{ names: ["Settings"] }]);
    let saves = 0;
    engine.evaluate = (async () => false) as Engine["evaluate"];
    engine.persistSession = async () => {
      saves += 1;
    };
    const substrate = new Substrate(engine, { settleBudgetMs: 2_000, waitFor: "main table" });
    const view = await substrate.settle();
    expect(view.unsettled?.waitingFor).toBe("main table");
    expect(saves).toBe(1);

    // A sign-in form never shows the app's wait-for: false settles on quiet alone.
    const started = Date.now();
    const quiet = await substrate.settle(false);
    expect(quiet.unsettled).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_900);
  }, 15_000);

  it("marks a capture unsettled when the budget runs out with requests pending", async () => {
    const stuck = { names: ["Loading"], pending: ["https://app.test/api/v1/titles"] };
    const view = await new Substrate(scripted([stuck]), { settleBudgetMs: 1_000 }).settle();
    expect(view.unsettled?.pending).toEqual(["https://app.test/api/v1/titles"]);
  }, 15_000);

  it("sees a change past the first 4000 characters of a long page", async () => {
    const nav = Array.from({ length: 400 }, (_, index) => `Navigation item ${index}`);
    const engine = scripted([
      { names: [...nav, "Loading"] },
      { names: [...nav, "Loading"] },
      { names: [...nav, "Loading"] },
      { names: [...nav, "Title 1"] },
    ]);
    const view = await new Substrate(engine, { settleBudgetMs: 8_000 }).settle();
    expect(view.snapshot.nodes.at(-1)?.name).toBe("Title 1");
  }, 15_000);
});

describe("relogin", () => {
  function site() {
    let signedIn = false;
    let at = "https://app.test/";
    const field = (name: string) => ({
      nodeId: name,
      role: "textbox",
      name,
      ignored: false,
      visible: true,
      properties: {},
      childIds: [],
    });
    const engine = {
      navigate: async (url: string) => {
        const path = new URL(url).pathname;
        at = signedIn || path === "/sign-in" ? url : "https://app.test/sign-in?next=x";
        return { url: at, title: "", status: 200 };
      },
      snapshot: async () => ({
        doc: 1,
        v: 0,
        url: at,
        title: "",
        nodes: new URL(at).pathname === "/sign-in" ? [field("Email"), field("Password")] : [],
      }),
      dispatch: async () => ({ ok: true, doc: 1, v: 0, url: at, title: "", effects: [] }),
      evaluate: async () => undefined,
      close: async () => undefined,
    } as unknown as Engine;
    return { engine, signIn: () => (signedIn = true), signOut: () => (signedIn = false) };
  }

  it("signs in again when a navigation lands on the sign-in form, once", async () => {
    const app = site();
    let replays = 0;
    const substrate = new Substrate(app.engine, {
      settleBudgetMs: 0,
      relogin: {
        loginPath: "/sign-in",
        fields: ["Email", "Password"],
        replay: async () => {
          replays += 1;
          app.signIn();
        },
      },
    });

    const view = await substrate.goto("https://app.test/titles");
    expect(new URL(view.snapshot.url).pathname).toBe("/titles");
    expect(replays).toBe(1);

    // A sign-in that does not hold is reported by the page, not retried forever.
    app.signOut();
    const again = await substrate.goto("https://app.test/titles");
    expect(new URL(again.snapshot.url).pathname).toBe("/sign-in");
    expect(replays).toBe(1);
  });

  it("returns the sign-in page, not an error, when signing in again fails", async () => {
    const app = site();
    const substrate = new Substrate(app.engine, {
      settleBudgetMs: 0,
      relogin: {
        loginPath: "/sign-in",
        fields: ["Email"],
        replay: async () => {
          throw new Error("set QA_PASSWORD to sign in");
        },
      },
    });
    const view = await substrate.goto("https://app.test/titles");
    expect(new URL(view.snapshot.url).pathname).toBe("/sign-in");
  });

  it("signs in again when a fast capture settles onto the sign-in form", async () => {
    const app = site();
    let replays = 0;
    const substrate = new Substrate(app.engine, {
      settleBudgetMs: 2_000,
      relogin: {
        loginPath: "/sign-in",
        fields: ["Email"],
        replay: async () => {
          replays += 1;
          app.signIn();
        },
      },
    });
    // A url op: navigate without settling, then settle on a miss.
    await substrate.goto("https://app.test/titles", { settle: false });
    const view = await substrate.settle();
    expect(replays).toBe(1);
    expect(new URL(view.snapshot.url).pathname).toBe("/titles");
  }, 10_000);

  it("needs a password field to sign in again for a scripted sign-in", async () => {
    const app = site();
    let replays = 0;
    const substrate = new Substrate(app.engine, {
      settleBudgetMs: 0,
      relogin: {
        loginPath: "/sign-in",
        fields: [],
        replay: async () => {
          replays += 1;
        },
      },
    });
    // The fake's form has no password-typed field, so this is not taken for sign-in.
    await substrate.goto("https://app.test/titles");
    expect(replays).toBe(0);
  });

  it("does not sign in when asked for the sign-in page itself", async () => {
    const app = site();
    let replays = 0;
    const substrate = new Substrate(app.engine, {
      settleBudgetMs: 0,
      relogin: {
        loginPath: "/sign-in",
        fields: ["Email"],
        replay: async () => {
          replays += 1;
        },
      },
    });
    await substrate.goto("https://app.test/sign-in");
    expect(replays).toBe(0);
  });
});

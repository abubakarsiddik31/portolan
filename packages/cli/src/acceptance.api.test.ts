import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runQa } from "./commands/qa.js";

/**
 * A fresh repo that holds only an OpenAPI file and a backend. The CLI is driven the way a
 * person or an agent would drive it, with Chrome made unavailable: nothing here may need it.
 */

const SPEC = `openapi: 3.0.3
info: { title: Draft API, version: "1" }
security:
  - bearer: []
paths:
  /health:
    get:
      operationId: health
      security: []
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema: { type: object, required: [ok], properties: { ok: { type: boolean } } }
  /notes:
    get:
      operationId: listNotes
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema: { type: array, items: { $ref: "#/components/schemas/Note" } }
    post:
      operationId: createNote
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: "#/components/schemas/NoteInput" }
      responses:
        "201":
          description: created
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Note" }
        "422": { description: invalid }
  /notes/{id}:
    parameters:
      - { name: id, in: path, required: true, schema: { type: string } }
    get:
      operationId: getNote
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Note" }
        "404": { description: missing }
    delete:
      operationId: deleteNote
      responses:
        "204": { description: gone }
        "404": { description: missing }
components:
  securitySchemes:
    bearer: { type: http, scheme: bearer }
  schemas:
    NoteInput:
      type: object
      required: [title]
      properties:
        title: { type: string, minLength: 1, maxLength: 40 }
    Note:
      type: object
      required: [id, title]
      properties:
        id: { type: string }
        title: { type: string }
`;

const TOKEN = "draft-app-token";
const servers: Server[] = [];

async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

/** A tiny notes backend. `lax` makes it accept an empty title, a bug the suite must catch. */
async function startBackend(options: { lax?: boolean } = {}): Promise<string> {
  const notes = new Map<string, { id: string; title: string }>();
  let next = 0;

  const server = createServer(async (request, response) => {
    const send = (status: number, payload?: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(payload === undefined ? undefined : JSON.stringify(payload));
    };
    const url = new URL(request.url ?? "/", "http://x");

    if (url.pathname === "/health") return send(200, { ok: true });
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: "auth" });

    if (url.pathname === "/notes" && request.method === "GET")
      return send(200, [...notes.values()]);
    if (url.pathname === "/notes" && request.method === "POST") {
      const input = (await body(request)) as { title?: unknown } | undefined;
      const title = input?.title;
      const valid =
        typeof title === "string" && title.length <= 40 && (title.length > 0 || options.lax);
      if (!valid) return send(422, { error: "invalid" });
      next += 1;
      const note = { id: `n${next}`, title };
      notes.set(note.id, note);
      return send(201, note);
    }

    const match = /^\/notes\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const note = notes.get(match[1] ?? "");
      if (request.method === "GET") return note ? send(200, note) : send(404, { error: "no" });
      if (request.method === "DELETE") {
        if (!note) return send(404, { error: "no" });
        notes.delete(note.id);
        return send(204);
      }
    }
    return send(404, { error: "no" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function repo(baseUrl: string): string {
  const root = mkdtempSync(join(tmpdir(), "portolan-api-accept-"));
  writeFileSync(join(root, "openapi.yaml"), SPEC, "utf8");
  mkdirSync(join(root, ".portolan"), { recursive: true });
  writeFileSync(
    join(root, ".portolan", "config.json"),
    JSON.stringify({
      qa: { baseUrl, timeoutMs: 3_000 },
      environments: {
        dev: {
          baseUrl,
          writes: true,
          auth: { admin: { type: "bearer", env: "QA_ADMIN_TOKEN" } },
        },
      },
    }),
    "utf8",
  );
  return root;
}

async function qa(root: string, ...argv: string[]): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await runQa(
    [...argv, "--dir", root, "--config", join(root, ".portolan", "config.json")],
    {
      out: (line) => void lines.push(line),
      err: (line) => void lines.push(line),
    },
  );
  return { code, text: lines.join("\n") };
}

const saved = { chrome: process.env.CHROME_PATH, token: process.env.QA_ADMIN_TOKEN };
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
  if (saved.chrome === undefined) delete process.env.CHROME_PATH;
  else process.env.CHROME_PATH = saved.chrome;
  if (saved.token === undefined) delete process.env.QA_ADMIN_TOKEN;
  else process.env.QA_ADMIN_TOKEN = saved.token;
});

describe("a draft app, tested from its OpenAPI file alone", () => {
  it("init, generate, verify and run pass against a correct backend, with no browser", async () => {
    process.env.CHROME_PATH = "/nonexistent/chrome";
    process.env.QA_ADMIN_TOKEN = TOKEN;
    const root = repo(await startBackend());

    expect((await qa(root, "api", "init", "--spec", "openapi.yaml")).code).toBe(0);
    expect(
      readFileSync(join(root, ".portolan", "skills", "portolan-qa-api", "SKILL.md"), "utf8"),
    ).toContain("portolan-qa-api");

    const plan = await qa(root, "api", "plan");
    expect(plan.code).toBe(0);

    const generated = await qa(root, "api", "generate", "--json");
    expect(generated.code).toBe(0);
    expect((JSON.parse(generated.text) as { written: string[] }).written.length).toBeGreaterThan(8);

    const verify = await qa(root, "verify", "--suite", "api", "--env", "dev", "--as", "admin");
    expect(verify.text).not.toContain("FAILED");
    expect(verify.code).toBe(0);

    const run = await qa(root, "run", "--suite", "api", "--env", "dev", "--as", "admin", "--json");
    expect(run.code).toBe(0);

    const coverage = await qa(root, "api", "coverage", "--json");
    expect(coverage.code).toBe(0);
  });

  it("a backend that accepts invalid input fails verification, and names the case", async () => {
    process.env.CHROME_PATH = "/nonexistent/chrome";
    process.env.QA_ADMIN_TOKEN = TOKEN;
    const root = repo(await startBackend({ lax: true }));

    await qa(root, "api", "init", "--spec", "openapi.yaml");
    await qa(root, "api", "generate");
    const verify = await qa(root, "verify", "--suite", "api", "--env", "dev", "--as", "admin");

    expect(verify.code).toBe(1);
    expect(verify.text).toMatch(/FAILED\s+api\/createnote\/invalid\//);
  });

  it("a missing credential is reported as such, not as a test failure of the backend", async () => {
    process.env.CHROME_PATH = "/nonexistent/chrome";
    delete process.env.QA_ADMIN_TOKEN;
    const root = repo(await startBackend());

    await qa(root, "api", "init", "--spec", "openapi.yaml");
    await qa(root, "api", "generate");
    const run = await qa(
      root,
      "run",
      "--suite",
      "api",
      "--env",
      "dev",
      "--as",
      "admin",
      "--allow-unverified",
      "--json",
    );

    expect(run.code).not.toBe(0);
    expect(run.text).toMatch(/auth_missing|QA_ADMIN_TOKEN/);
  });
});

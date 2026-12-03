import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** The bearer token the fixture app accepts. */
export const TEST_TOKEN = "tok-live-7f3a9c";

export type FixtureApp = {
  baseUrl: string;
  /** Every request the app saw, in order. */
  requests: Array<{
    method: string;
    url: string;
    headers: IncomingMessage["headers"];
    body: string;
  }>;
  /** Items currently stored. */
  items: Map<string, { id: string; name: string }>;
  close(): Promise<void>;
};

/**
 * A small JSON API for tests: sign-in, a protected `/me`, and CRUD on `/items`.
 * It also has routes that misbehave on purpose: `/slow`, `/hang` and `/redirect`.
 */
export async function startFixtureApp(
  options: {
    /** DELETE answers 204 but keeps the item. */
    deleteLeaks?: boolean;
    /** POST /items accepts an empty name. */
    acceptInvalid?: boolean;
    /** /items and /me answer without a token. */
    ignoreAuth?: boolean;
    /** POST /items crashes (500) on a name that is not a string. */
    crashOnBadType?: boolean;
  } = {},
): Promise<FixtureApp> {
  const items = new Map<string, { id: string; name: string }>();
  const requests: FixtureApp["requests"] = [];
  let next = 1;

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body,
      });
      handle(request, response, body);
    });
  });

  const handle = (
    request: IncomingMessage,
    response: ServerResponse,
    body: string,
  ): true | undefined => {
    const url = new URL(request.url ?? "/", "http://fixture");
    const method = request.method ?? "GET";
    const authorized =
      options.ignoreAuth === true || request.headers.authorization === `Bearer ${TEST_TOKEN}`;
    const send = (
      status: number,
      payload?: unknown,
      headers: Record<string, string> = {},
    ): true => {
      const text = payload === undefined ? "" : JSON.stringify(payload);
      response.writeHead(status, {
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      });
      response.end(text);
      return true;
    };

    if (method === "POST" && url.pathname === "/auth/token") {
      const form = new URLSearchParams(body);
      const json = body.startsWith("{") ? (JSON.parse(body) as Record<string, string>) : {};
      const user = form.get("username") ?? json.username;
      const password = form.get("password") ?? json.password;
      if (user === "admin" && password === "correct-horse") return send(200, { token: TEST_TOKEN });
      return send(401, { error: "bad credentials" });
    }

    if (url.pathname === "/slow") {
      setTimeout(() => send(200, { ok: true }), 1_500);
      return;
    }
    if (url.pathname === "/hang") return; // never answers
    if (url.pathname === "/redirect")
      return send(302, undefined, { location: "http://other.example/x" });
    if (url.pathname === "/echo") {
      return send(200, { query: Object.fromEntries(url.searchParams), headers: request.headers });
    }

    if (!authorized) return send(401, { error: "unauthorized" });

    if (method === "GET" && url.pathname === "/me") return send(200, { id: "u1", name: "Admin" });

    if (method === "GET" && url.pathname === "/items") {
      return send(200, { items: [...items.values()] });
    }

    if (method === "POST" && url.pathname === "/items") {
      const parsed = parseObject(body);
      if (options.crashOnBadType === true && typeof parsed.name !== "string") {
        return send(500, { error: "internal error" });
      }
      const empty = typeof parsed.name === "string" && parsed.name.length === 0;
      if (
        typeof parsed.name !== "string" ||
        (empty && options.acceptInvalid !== true) ||
        parsed.name.length > 50
      ) {
        return send(400, { error: "name is required" });
      }
      const item = { id: `i${next++}`, name: parsed.name };
      items.set(item.id, item);
      return send(201, item, { location: `/items/${item.id}` });
    }

    const match = /^\/items\/([^/]+)$/.exec(url.pathname);
    if (match?.[1] !== undefined) {
      const id = match[1];
      const item = items.get(id);
      if (method === "GET")
        return item === undefined ? send(404, { error: "not found" }) : send(200, item);
      if (method === "PUT") {
        if (item === undefined) return send(404, { error: "not found" });
        const parsed = parseObject(body);
        if (typeof parsed.name !== "string" || parsed.name.length === 0) {
          return send(400, { error: "name is required" });
        }
        item.name = parsed.name;
        return send(200, item);
      }
      if (method === "DELETE") {
        if (item === undefined) return send(404, { error: "not found" });
        if (options.deleteLeaks !== true) items.delete(id);
        return send(204);
      }
    }

    return send(404, { error: "no route" });
  };

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    items,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** The fixture app's contract, as an OpenAPI 3.0 document. */
export const FIXTURE_OPENAPI = `openapi: 3.0.3
info:
  title: Fixture API
  version: 1.0.0
x-portolan-qa:
  latency_ms: 2000
security:
  - bearerAuth: []
paths:
  /auth/token:
    post:
      operationId: createToken
      security: []
      requestBody:
        required: true
        content:
          application/x-www-form-urlencoded:
            schema:
              type: object
              required: [username, password]
              properties:
                username: { type: string }
                password: { type: string }
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                type: object
                required: [token]
                properties:
                  token: { type: string }
        "401":
          description: bad credentials
  /me:
    get:
      operationId: getMe
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                type: object
                required: [id, name]
                properties:
                  id: { type: string }
                  name: { type: string }
  /items:
    get:
      operationId: listItems
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                type: object
                required: [items]
                properties:
                  items:
                    type: array
                    items:
                      $ref: "#/components/schemas/Item"
    post:
      operationId: createItem
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/ItemInput"
      responses:
        "201":
          description: created
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Item"
        "400":
          description: invalid
  /items/{id}:
    parameters:
      - name: id
        in: path
        required: true
        schema: { type: string }
    get:
      operationId: getItem
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Item"
        "404":
          description: not found
    put:
      operationId: updateItem
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/ItemInput"
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Item"
        "404":
          description: not found
    delete:
      operationId: deleteItem
      responses:
        "204":
          description: deleted
        "404":
          description: not found
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
  schemas:
    ItemInput:
      type: object
      required: [name]
      properties:
        name: { type: string, minLength: 1, maxLength: 50 }
    Item:
      type: object
      required: [id, name]
      properties:
        id: { type: string }
        name: { type: string }
`;

/** A JSON object body, or `{}` for anything else, so a malformed body is a 400 and never a crash. */
function parseObject(body: string): { name?: unknown } {
  try {
    const value: unknown = JSON.parse(body);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as { name?: unknown })
      : {};
  } catch {
    return {};
  }
}

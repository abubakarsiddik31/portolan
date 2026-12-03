import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** The bearer token the fixture app accepts. */
export const TEST_TOKEN = "tok-live-7f3a9c";
/** A second account's token: what it creates belongs to it alone. */
export const OTHER_TOKEN = "tok-live-b81e44";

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
    /** How /chat/stream misbehaves. */
    streamBug?: "no-terminal" | "error-event" | "stall" | "wrong-order" | "cut" | "bad-json";
    /** Every 4th /chat/structured answer is not what the schema says. */
    flaky?: boolean;
    /** Any account can read, change and delete any item. */
    noOwnerCheck?: boolean;
    /** POST /items makes a new item even when the Idempotency-Key repeats. */
    ignoreIdempotencyKey?: boolean;
    /** The list keeps showing an item after it is deleted. */
    staleList?: boolean;
  } = {},
): Promise<FixtureApp> {
  const items = new Map<string, { id: string; name: string }>();
  const requests: FixtureApp["requests"] = [];
  let next = 1;
  let structuredCalls = 0;
  const owners = new Map<string, string>();
  const byKey = new Map<string, { id: string; name: string }>();
  const deleted: Array<{ id: string; name: string }> = [];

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
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    const authorized = options.ignoreAuth === true || token === TEST_TOKEN || token === OTHER_TOKEN;
    const caller = token ?? "anonymous";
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

    if (url.pathname.startsWith("/chat/") && method === "POST") {
      const prompt = (parseObject(body) as { prompt?: unknown }).prompt;
      if (typeof prompt !== "string" || prompt.length === 0) {
        return send(400, { error: "prompt is required" });
      }
    }

    if (url.pathname === "/chat/stream" && method === "POST") {
      streamChat(response, options.streamBug);
      return;
    }

    if (url.pathname === "/chat/structured" && method === "POST") {
      structuredCalls += 1;
      const bad = options.flaky === true && structuredCalls % 4 === 0;
      const content = bad ? "Sure! Here is the weather: sunny" : '{"city":"Paris","temp":21}';
      return send(200, { choices: [{ message: { role: "assistant", content } }] });
    }

    if (url.pathname === "/ndjson" && method === "GET") {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.write('{"n":1}\n{"n":2}\n');
      setTimeout(() => response.end('{"n":3}\n{"done":true}'), 5);
      return;
    }

    if (method === "GET" && url.pathname === "/me") return send(200, { id: "u1", name: "Admin" });

    if (method === "GET" && url.pathname === "/items") {
      const mine = [...items.values()].filter((item) => owners.get(item.id) === caller);
      return send(200, { items: options.staleList === true ? [...mine, ...deleted] : mine });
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
      const key = request.headers["idempotency-key"];
      const replay = typeof key === "string" ? byKey.get(`${caller}:${key}`) : undefined;
      if (replay !== undefined && options.ignoreIdempotencyKey !== true) {
        return send(201, replay, { location: `/items/${replay.id}` });
      }

      const item = { id: `i${next++}`, name: parsed.name };
      items.set(item.id, item);
      owners.set(item.id, caller);
      if (typeof key === "string") byKey.set(`${caller}:${key}`, item);
      return send(201, item, { location: `/items/${item.id}` });
    }

    const match = /^\/items\/([^/]+)$/.exec(url.pathname);
    if (match?.[1] !== undefined) {
      const id = match[1];
      const found = items.get(id);
      // Someone else's item looks like it does not exist.
      const item =
        found !== undefined && (options.noOwnerCheck === true || owners.get(id) === caller)
          ? found
          : undefined;
      if (method === "GET")
        return item === undefined ? send(404, { error: "not found" }) : send(200, item);
      if (method === "PUT") {
        if (item === undefined) return send(404, { error: "not found" });
        const parsed = parseObject(body);
        if (
          typeof parsed.name !== "string" ||
          parsed.name.length === 0 ||
          parsed.name.length > 50
        ) {
          return send(400, { error: "name is required" });
        }
        item.name = parsed.name;
        return send(200, item);
      }
      if (method === "DELETE") {
        if (item === undefined) return send(404, { error: "not found" });
        if (options.deleteLeaks !== true) items.delete(id);
        deleted.push({ ...item });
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
      parameters:
        - name: Idempotency-Key
          in: header
          required: false
          schema: { type: string }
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

const DELTAS = ['{"city":', '"Paris",', '"temp":21}'];

/** An SSE chat reply: start, deltas that add up to JSON, done, then `[DONE]`. */
function streamChat(response: ServerResponse, bug: string | undefined): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });

  const event = (name: string, data: unknown): string =>
    `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const delta = (text: string): string =>
    event("delta", { choices: [{ delta: { content: text } }] });

  const frames: Array<{ wait: number; text: string; split?: boolean }> = [];
  const start = { wait: 5, text: event("start", { id: "r1" }), split: true };

  if (bug === "wrong-order") frames.push({ wait: 5, text: delta(DELTAS[0] as string) }, start);
  else frames.push(start, { wait: 5, text: delta(DELTAS[0] as string) });

  if (bug === "error-event") {
    frames.push({ wait: 5, text: event("error", { error: "upstream failed" }) });
  } else {
    frames.push({ wait: bug === "stall" ? 400 : 5, text: delta(DELTAS[1] as string) });
    frames.push({ wait: 5, text: delta(bug === "bad-json" ? "oops" : (DELTAS[2] as string)) });
    if (bug !== "no-terminal") {
      frames.push({ wait: 5, text: event("done", { finish_reason: "stop" }) });
      frames.push({ wait: 5, text: "data: [DONE]\n\n" });
    }
  }

  const play = (index: number): void => {
    const frame = frames[index];
    if (frame === undefined) {
      response.end();
      return;
    }
    setTimeout(() => {
      if (bug === "cut" && index === 2) {
        response.destroy();
        return;
      }
      if (frame.split === true) {
        // Split inside the event name, so a parser has to buffer across chunks.
        response.write(frame.text.slice(0, 8));
        setTimeout(() => {
          response.write(frame.text.slice(8));
          play(index + 1);
        }, 5);
        return;
      }
      response.write(frame.text);
      play(index + 1);
    }, frame.wait);
  };
  play(0);
}

/** An LLM-style API as OpenAPI, with the hints a team adds for streaming and structured output. */
export const FIXTURE_LLM_OPENAPI = `openapi: 3.1.0
info:
  title: Fixture LLM API
  version: 1.0.0
security:
  - bearerAuth: []
paths:
  /chat/stream:
    post:
      operationId: chatStream
      x-portolan-qa:
        safe: true
        stream:
          min_events: 3
          event_order: [start, "delta+", done]
          terminal: "[DONE]"
          no_error_event: true
          ttfb_ms: 1500
          assemble:
            path: choices.0.delta.content
            json_schema:
              type: object
              required: [city, temp]
              properties:
                city: { type: string }
                temp: { type: number }
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [prompt]
              properties:
                prompt: { type: string, minLength: 1 }
      responses:
        "200":
          description: a server-sent event stream
          content:
            text/event-stream:
              schema: { type: string }
  /chat/structured:
    post:
      operationId: chatStructured
      x-portolan-qa:
        safe: true
        samples: 8
        min_pass_rate: 0.7
        structured:
          path: choices.0.message.content
          schema:
            type: object
            required: [city, temp]
            properties:
              city: { type: string }
              temp: { type: number }
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [prompt]
              properties:
                prompt: { type: string, minLength: 1 }
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                type: object
                required: [choices]
                properties:
                  choices: { type: array, items: { type: object } }
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
`;

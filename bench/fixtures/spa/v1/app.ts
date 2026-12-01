import { randomUUID } from "node:crypto";

import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";

/**
 * A signed-in single-page app shaped like the one in issue #196: a sign-in
 * form rendered after a config call, an access token held only in memory, a
 * single-use refresh cookie that revokes its whole family on reuse, and pages
 * whose data loads after navigation. Background traffic (a poll, a long poll,
 * an event stream and an optional third-party script) is what a real app adds
 * and what a settle must not wait on.
 */
export type SpaOptions = {
  logger?: boolean;
  /** Delay of the config call the sign-in form waits for. */
  formDelayMs?: number;
  /** Delay of the refresh call every signed-in page makes first. */
  refreshDelayMs?: number;
  /** Delay before the list API sends its headers. */
  listDelayMs?: number;
  /** Delay between the list API's headers and the rest of its body. */
  bodyDelayMs?: number;
  /** Same-host poll every second. Default true. */
  poll?: boolean;
  /** How long each poll takes to answer. Default 100 ms. */
  pollDelayMs?: number;
  /** A long poll held for 20 s and re-issued. Default true. */
  longPoll?: boolean;
  /** An event stream. Default true. */
  sse?: boolean;
  /** URL of a script the page loads from another host, which may never finish. */
  thirdParty?: string;
};

export type SpaState = {
  /** Every non-GET request to /api/v1/titles: the writes the app received. */
  writes: string[];
  /** Successful refreshes. */
  refreshes: number;
  /** Refresh families revoked because a used token was presented again. */
  revoked: number;
};

export const SPA_EMAIL = "qa@example.com";
export const SPA_PASSWORD = "portolan";

const TITLES = Array.from({ length: 6 }, (_, index) => ({
  id: index + 1,
  name: `Title ${index + 1}`,
  status: ["draft", "published", "archived"][index % 3] as string,
}));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function buildSpaApp(
  options: SpaOptions = {},
): Promise<FastifyInstance & { spa: SpaState }> {
  const app = Fastify({ logger: options.logger ?? false });
  await app.register(cookie);

  const state: SpaState = { writes: [], refreshes: 0, revoked: 0 };
  // refresh token -> family; a token is single-use.
  const tokens = new Map<string, { family: string; used: boolean }>();
  const revokedFamilies = new Set<string>();
  const access = new Set<string>();

  const issue = (family: string): { refresh: string; access: string } => {
    const refresh = randomUUID();
    tokens.set(refresh, { family, used: false });
    const token = randomUUID();
    access.add(token);
    return { refresh, access: token };
  };
  const cookieOptions = {
    path: "/api/v1/auth",
    httpOnly: true,
    sameSite: "lax" as const,
    maxAge: 3600,
  };

  const authorized = (header: string | undefined): boolean =>
    header !== undefined && access.has(header.replace(/^Bearer /, ""));

  app.get("/api/v1/config", async () => {
    await sleep(options.formDelayMs ?? 800);
    return { name: "Titles" };
  });

  app.post<{ Body: { email?: string; password?: string } }>(
    "/api/v1/auth/login",
    async (request, reply) => {
      const body = request.body ?? {};
      if (body.email !== SPA_EMAIL || body.password !== SPA_PASSWORD) {
        return reply.code(401).send({ error: "invalid credentials" });
      }
      const issued = issue(randomUUID());
      reply.setCookie("rt", issued.refresh, cookieOptions);
      return { access: issued.access };
    },
  );

  app.post("/api/v1/auth/refresh", async (request, reply) => {
    await sleep(options.refreshDelayMs ?? 1_200);
    const presented = request.cookies.rt;
    const entry = presented === undefined ? undefined : tokens.get(presented);
    if (entry === undefined || revokedFamilies.has(entry.family)) {
      return reply.code(401).send({ error: "signed out" });
    }
    if (entry.used) {
      // Reuse of a rotated token: assume theft and end every session in the family.
      revokedFamilies.add(entry.family);
      state.revoked += 1;
      return reply.code(401).send({ error: "token reused" });
    }
    entry.used = true;
    const issued = issue(entry.family);
    state.refreshes += 1;
    reply.setCookie("rt", issued.refresh, cookieOptions);
    return { access: issued.access };
  });

  app.get<{ Querystring: { status?: string } }>("/api/v1/titles", async (request, reply) => {
    if (!authorized(request.headers.authorization)) {
      return reply.code(401).send({ error: "no access token" });
    }
    const status = request.query.status;
    const rows = TITLES.filter((row) => status === undefined || row.status === status);
    const json = JSON.stringify(rows);

    await sleep(options.listDelayMs ?? 600);
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "application/json" });
    // Headers now, body later: the page renders only once the body is parsed.
    reply.raw.write(json.slice(0, 1));
    await sleep(options.bodyDelayMs ?? 600);
    reply.raw.end(json.slice(1));
    return reply;
  });

  app.post("/api/v1/titles", async (request, reply) => {
    if (!authorized(request.headers.authorization)) return reply.code(401).send({});
    state.writes.push("POST /api/v1/titles");
    return { id: TITLES.length + 1 };
  });

  app.get("/api/v1/reviews", async (request, reply) => {
    if (!authorized(request.headers.authorization)) return reply.code(401).send({});
    await sleep(options.listDelayMs ?? 600);
    return [{ id: 1, title: "Title 1", reviewer: "Sam" }];
  });

  app.get("/api/v1/notifications", async () => {
    await sleep(options.pollDelayMs ?? 100);
    return { unread: 0 };
  });

  app.get("/api/v1/events", async (_request, reply) => {
    await sleep(20_000);
    return reply.code(204).send();
  });

  app.get("/api/v1/stream", (_request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    reply.raw.write("data: hello\n\n");
    const timer = setInterval(() => reply.raw.write("data: tick\n\n"), 2_000);
    reply.raw.on("close", () => clearInterval(timer));
  });

  for (const path of ["/", "/sign-in", "/titles", "/titles/:id", "/reviews", "/users"]) {
    app.get(path, async (_request, reply) => reply.type("text/html").send(shell(options)));
  }

  return Object.assign(app, { spa: state }) as FastifyInstance & { spa: SpaState };
}

function shell(options: SpaOptions): string {
  const config = JSON.stringify({
    poll: options.poll ?? true,
    longPoll: options.longPoll ?? true,
    sse: options.sse ?? true,
    thirdParty: options.thirdParty ?? null,
  });

  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Titles</title></head>
<body>
<div id="root"></div>
<div id="portal"></div>
<script>
const CONFIG = ${config};
const root = document.getElementById("root");
let access = null;

const spinner = (label) => '<div role="progressbar" aria-label="' + label + '"></div>';
const api = (path, init = {}) =>
  fetch(path, { ...init, headers: { ...(init.headers || {}), authorization: "Bearer " + access } });

async function signIn() {
  root.innerHTML = spinner("Loading");
  await fetch("/api/v1/config");
  root.innerHTML =
    '<main><h1>Sign in</h1><form id="f">' +
    '<label>Email <input name="email" type="email"></label>' +
    '<label>Password <input name="password" type="password"></label>' +
    '<button type="submit">Sign In</button><p id="error" role="alert"></p></form></main>';
  document.getElementById("f").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.target;
    const response = await fetch("/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: form.email.value, password: form.password.value }),
    });
    if (!response.ok) {
      document.getElementById("error").textContent = "Wrong email or password";
      return;
    }
    const next = new URLSearchParams(location.search).get("next") || "/titles";
    location.assign(next);
  });
}

function layout() {
  root.innerHTML =
    '<nav aria-label="Primary"><a href="/titles">Titles</a> <a href="/reviews">Reviews</a> <a href="/users">Users</a></nav>' +
    '<main id="main"></main>';
}

async function titles(status) {
  const main = document.getElementById("main");
  main.innerHTML = "<h1>Titles</h1>" + spinner("Loading titles");
  const rows = await (await api("/api/v1/titles" + (status ? "?status=" + status : ""))).json();
  main.innerHTML =
    '<h1>Titles</h1><button id="new">New Title</button>' +
    '<div role="group" aria-label="Filters">' +
    '<button data-status="draft">Draft</button><button data-status="published">Published</button>' +
    '<button data-status="archived">Archived</button><button id="clear">Clear filters</button></div>' +
    "<table><thead><tr><th>Title</th><th>Status</th><th>Actions</th></tr></thead><tbody>" +
    rows
      .map(
        (row) =>
          '<tr><td><a href="/titles/' + row.id + '">' + row.name + "</a></td><td>" + row.status +
          '</td><td><button aria-label="Actions for ' + row.name +
          '"><svg aria-hidden="true" width="16" height="16"><circle cx="8" cy="8" r="2"></circle></svg></button></td></tr>',
      )
      .join("") +
    '</tbody></table><nav aria-label="Pagination"><button>Previous</button><button>Next</button></nav>';
  for (const button of main.querySelectorAll("[data-status]")) {
    button.addEventListener("click", () => titles(button.dataset.status));
  }
  document.getElementById("clear").addEventListener("click", () => titles());
  document.getElementById("new").addEventListener("click", async () => {
    await api("/api/v1/titles", { method: "POST" });
    titles();
  });
}

async function title(id) {
  const main = document.getElementById("main");
  main.innerHTML = '<h1>Title ' + id + '</h1><a href="/titles">Back to titles</a>';
}

async function reviews() {
  const main = document.getElementById("main");
  main.innerHTML = "<h1>Reviews</h1>" + spinner("Loading reviews");
  const rows = await (await api("/api/v1/reviews")).json();
  main.innerHTML =
    "<h1>Reviews</h1><ul>" +
    rows.map((row) => "<li>" + row.title + " by " + row.reviewer + ' <button>Approve</button></li>').join("") +
    "</ul>";
}

function users() {
  document.getElementById("main").innerHTML = '<h1>Users</h1><button>Invite user</button>';
}

function background() {
  if (CONFIG.poll) setInterval(() => api("/api/v1/notifications"), 1000);
  if (CONFIG.longPoll) {
    const loop = () => api("/api/v1/events").finally(loop);
    loop();
  }
  if (CONFIG.sse) new EventSource("/api/v1/stream");
  if (CONFIG.thirdParty) {
    const script = document.createElement("script");
    script.src = CONFIG.thirdParty;
    document.head.appendChild(script);
  }
}

async function boot() {
  const path = location.pathname;
  if (path === "/sign-in") return signIn();
  root.innerHTML = spinner("Loading");
  const response = await fetch("/api/v1/auth/refresh", { method: "POST" });
  if (!response.ok) {
    location.replace("/sign-in?next=" + encodeURIComponent(path + location.search));
    return;
  }
  access = (await response.json()).access;
  layout();
  background();
  if (path === "/" || path === "/titles") {
    if (path === "/") history.replaceState(null, "", "/titles?page=1");
    return titles();
  }
  if (path.startsWith("/titles/")) return title(path.split("/")[2]);
  if (path === "/reviews") return reviews();
  if (path === "/users") return users();
}

boot();
</script>
</body>
</html>`;
}

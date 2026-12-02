import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import type {
  PlaywrightEngine,
  Substrate,
  SubstrateOptions,
  SubstrateView,
} from "@abubakarsiddiik/substrate";

/** How to sign in without a person. Holds env var names, never values. */
export type AuthRecipe = {
  url: string;
  fills?: Array<{ role?: string; name: string; env: string }>;
  /** The submit button's accessible name. Default: a button that reads like one. */
  submit?: string;
  /** A module whose default export is `async (page) => void` that signs in. */
  script?: string;
  /** What signed in looks like: a path the URL reaches, or a CSS selector. */
  wait_for?: string;
  /**
   * The path the sign-in form was on when the recipe last ran. It differs from
   * `url`'s when the app redirects to its sign-in page.
   */
  login_path?: string;
  /**
   * The app rotates its refresh token on every use (a single-use cookie), seen
   * when signing in. Verification then runs one browser at a time, since
   * parallel browsers from one saved session would spend each other's token.
   */
  rotating?: boolean;
};

/**
 * Sign in again on this substrate when a navigation lands on the sign-in
 * form. The substrate is passed by a getter, since it is built with this.
 */
export function reloginFor(
  recipe: AuthRecipe,
  engine: PlaywrightEngine,
  substrate: () => Substrate,
  env: NodeJS.ProcessEnv = process.env,
): NonNullable<SubstrateOptions["relogin"]> | undefined {
  if (recipe.fills === undefined || recipe.fills.length === 0) {
    return recipe.script === undefined
      ? undefined
      : {
          loginPath: recipe.login_path ?? new URL(recipe.url).pathname,
          fields: [],
          replay: async () => {
            await replayRecipe(recipe, engine, substrate(), env);
          },
        };
  }
  return {
    loginPath: recipe.login_path ?? new URL(recipe.url).pathname,
    fields: recipe.fills.map((fill) => fill.name),
    replay: async () => {
      await replayRecipe(recipe, engine, substrate(), env);
    },
  };
}

const SUBMIT_LIKE = /^(sign ?in|log ?in|submit|continue|next)\b/i;
const TEXT_ROLES = new Set(["textbox", "searchbox", "combobox"]);

/** `textbox:Username or email=APP_USER` or `Password=APP_PASSWORD`. */
export function parseFill(spec: string): NonNullable<AuthRecipe["fills"]>[number] {
  const equals = spec.lastIndexOf("=");
  const target = equals === -1 ? "" : spec.slice(0, equals);
  const env = equals === -1 ? "" : spec.slice(equals + 1).trim();
  if (target.length === 0 || !/^[A-Z_][A-Z0-9_]*$/i.test(env)) {
    throw new Error(`--fill "${spec}" must look like "textbox:Label=ENV_VAR" or "Label=ENV_VAR"`);
  }

  const colon = target.indexOf(":");
  const role = colon === -1 ? undefined : target.slice(0, colon).trim();
  const name = (colon === -1 ? target : target.slice(colon + 1)).trim();
  return { ...(role !== undefined && role.length > 0 ? { role } : {}), name, env };
}

/** A secret from `NAME`, or from the file `NAME_FILE` points to. Never from a config file. */
export function readSecret(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const direct = env[name];
  if (direct !== undefined && direct.length > 0) return direct;

  const file = env[`${name}_FILE`];
  if (file !== undefined && file.length > 0)
    return readFileSync(file, "utf8").replace(/\r?\n$/, "");

  throw new Error(`set ${name} (or ${name}_FILE) to sign in; it is not read from config`);
}

/**
 * Sign in by replaying a recipe on a fresh page, then leave the page signed in.
 * Values come from the environment at call time and appear in no message.
 */
export async function replayRecipe(
  recipe: AuthRecipe,
  engine: PlaywrightEngine,
  substrate: Substrate,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ loginPath: string }> {
  if (recipe.script !== undefined) {
    const mod = (await import(pathToFileURL(recipe.script).href)) as {
      default?: (page: unknown) => Promise<void>;
    };
    if (typeof mod.default !== "function") {
      throw new Error(`${recipe.script} must export a default async function (page) => void`);
    }
    const run = mod.default;
    await engine.navigate(recipe.url);
    const scriptLoginPath = new URL(engine.url()).pathname;
    await engine.withPage(async (page) => run(page));
    await waitForSignedIn(recipe, engine);
    return { loginPath: scriptLoginPath };
  }

  const fills = recipe.fills ?? [];
  if (fills.length === 0) throw new Error("the recipe has no --fill and no --script");

  // The sign-in form never shows what a ready app page does: no wait-for here.
  let view = await substrate.goto(recipe.url, { waitFor: false });
  const loginPath = new URL(view.snapshot.url).pathname;
  const used = new Set<string>();

  // A sign-in form an SPA renders after a config or session call can still be
  // missing once the page has settled. Wait for it to appear before failing;
  // a form that is there but does not match fails at once, naming its fields.
  const started = Date.now();
  while (fieldCount(view) === 0 && Date.now() - started < FIELD_WAIT_MS) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    view = await substrate.view();
  }
  const waited = Date.now() - started;

  for (const [index, fill] of fills.entries()) {
    const value = readSecret(fill.env, env);
    const node = findField(view, fill, index, used);
    if (node === undefined) {
      throw new Error(
        `no field "${fill.name}" on ${loginPath}; the page offers: ${fieldNames(view).join(", ") || "no fields"}${waited >= FIELD_WAIT_MS ? ` (waited ${Math.round(waited / 1000)}s for the form)` : ""}`,
      );
    }
    used.add(node.nodeId);

    const ref = view.refs.byNode.get(node.nodeId)?.ref;
    if (ref === undefined) throw new Error(`field "${fill.name}" has no ref`);
    const result = await substrate.act({ ref, do: "fill", value }, { settle: false });
    if (!result.ok) throw new Error(`could not fill "${fill.name}": ${result.code}`);
    view = substrate.state() ?? view;
  }

  const button = view.snapshot.nodes.find(
    (node) =>
      node.role === "button" &&
      node.visible &&
      (recipe.submit === undefined
        ? SUBMIT_LIKE.test(node.name)
        : node.name.toLowerCase() === recipe.submit.toLowerCase()),
  );
  if (button === undefined) {
    throw new Error(`no submit button${recipe.submit !== undefined ? ` "${recipe.submit}"` : ""}`);
  }
  const buttonRef = view.refs.byNode.get(button.nodeId)?.ref;
  if (buttonRef === undefined) throw new Error("the submit button has no ref");

  const submitted = await substrate.act({ ref: buttonRef, do: "click" }, { waitFor: false });
  if (!submitted.ok) throw new Error(`could not submit: ${submitted.code}`);

  let after = await substrate.settle(false);
  if (recipe.wait_for !== undefined) {
    await waitForSignedIn(recipe, engine);
    after = await substrate.settle(false);
  }
  // Still on the sign-in page with the fields in front of you means it did not
  // take: a label with no accessible name must not hide that.
  const fieldsLeft = after.snapshot.nodes.filter(
    (node) => node.visible && TEXT_ROLES.has(node.role),
  ).length;
  const stillThere =
    new URL(after.snapshot.url).pathname === loginPath && fieldsLeft >= fills.length;
  if (stillThere) {
    const alert = after.snapshot.nodes.find(
      (node) => node.role === "alert" && node.name.length > 0,
    );
    throw new Error(
      `sign-in did not complete; the page still shows the form${alert !== undefined ? ` (${alert.name.slice(0, 120)})` : ""}`,
    );
  }
  return { loginPath };
}

/**
 * Wait for the recipe's `wait_for`: a path on the app's own origin (an
 * identity provider's page with the same path does not count), or a CSS
 * selector on the page.
 */
async function waitForSignedIn(recipe: AuthRecipe, engine: PlaywrightEngine): Promise<void> {
  const waitFor = recipe.wait_for;
  if (waitFor === undefined) return;
  const app = new URL(recipe.url).origin;
  const trim = (value: string) => (value.length > 1 ? value.replace(/\/+$/, "") : value);
  const reached = async () => {
    if (waitFor.startsWith("/")) {
      const here = new URL(engine.url());
      return here.origin === app && trim(here.pathname) === trim(waitFor);
    }
    return engine.withPage(async (page) => (await page.$(waitFor)) !== null).catch(() => false);
  };
  const deadline = Date.now() + 30_000;
  while (!(await reached()) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!(await reached())) throw new Error(`sign-in did not reach ${waitFor} within 30s`);
}

function findField(
  view: SubstrateView,
  fill: { role?: string; name: string },
  index: number,
  used: Set<string>,
) {
  const fields = view.snapshot.nodes.filter(
    (node) => node.visible && !used.has(node.nodeId) && TEXT_ROLES.has(node.role),
  );
  const wanted = fill.name.toLowerCase();
  const roleOk = (role: string) => fill.role === undefined || role === fill.role;

  return (
    fields.find((node) => roleOk(node.role) && node.name.toLowerCase() === wanted) ??
    fields.find((node) => roleOk(node.role) && node.name.toLowerCase().includes(wanted)) ??
    fields.find((node) => node.properties.placeholder === fill.name) ??
    // A label with no for= has no accessible name: fall back to field order.
    fields[Math.min(index, fields.length - 1)]
  );
}

/** How long the sign-in form gets to appear after the page settles. */
const FIELD_WAIT_MS = 10_000;

function fieldCount(view: SubstrateView): number {
  return view.snapshot.nodes.filter((node) => node.visible && TEXT_ROLES.has(node.role)).length;
}

function fieldNames(view: SubstrateView): string[] {
  return view.snapshot.nodes
    .filter((node) => node.visible && TEXT_ROLES.has(node.role))
    .map((node) => (node.name.length > 0 ? `"${node.name}"` : "(unnamed)"));
}

/** The earliest `exp` of a JWT found in a saved session, as epoch milliseconds. */
export function sessionExpiry(storageState: unknown): number | undefined {
  const candidates: string[] = [];
  const state = storageState as {
    cookies?: Array<{ value?: string }>;
    origins?: Array<{ localStorage?: Array<{ value?: string }> }>;
  };
  for (const cookie of state.cookies ?? []) candidates.push(cookie.value ?? "");
  for (const origin of state.origins ?? []) {
    for (const entry of origin.localStorage ?? []) candidates.push(entry.value ?? "");
  }

  const expiries: number[] = [];
  for (const value of candidates) {
    for (const token of value.match(/[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g) ??
      []) {
      try {
        const payload = JSON.parse(
          Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
        ) as {
          exp?: unknown;
        };
        if (typeof payload.exp === "number") expiries.push(payload.exp * 1000);
      } catch {
        // Not a JWT; keep looking.
      }
    }
  }

  return expiries.length === 0 ? undefined : Math.min(...expiries);
}

/** `expires in 12m`, or `expired 3m ago`. */
export function describeExpiry(expiresAt: number, now: number): string {
  const minutes = Math.round(Math.abs(expiresAt - now) / 60_000);
  const span = minutes >= 120 ? `${Math.round(minutes / 60)}h` : `${minutes}m`;
  return expiresAt >= now ? `expires in ${span}` : `expired ${span} ago`;
}

/** True when a verification failure looks like a lapsed session, not a broken op. */
export function looksLikeAuthFailure(message: string): boolean {
  return /\b(log ?in|sign ?in|login page|unauthori[sz]ed|401|session (expired|has expired)|expired)\b/i.test(
    message,
  );
}

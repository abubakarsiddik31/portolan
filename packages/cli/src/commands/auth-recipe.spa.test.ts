import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BrowserHandle, findChrome, PlaywrightEngine, Substrate } from "@abubakarsiddiik/substrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildSpaApp, SPA_EMAIL, SPA_PASSWORD } from "../../../../bench/fixtures/spa/v1/app.js";

import { readRecipe, runAuthLogin } from "./auth.js";
import { replayRecipe } from "./auth-recipe.js";

const CHROME = findChrome();
const ENABLED =
  CHROME !== undefined && (process.env.CI !== "true" || process.env.PORTOLAN_BROWSER_TESTS === "1");

describe.skipIf(!ENABLED)("--fill sign-in on a form an SPA renders late (#196)", () => {
  let app: Awaited<ReturnType<typeof buildSpaApp>> | undefined;
  let base = "";

  beforeAll(async () => {
    // Background traffic off: this test is about the form, and 20 runs add up.
    app = await buildSpaApp({
      poll: false,
      longPoll: false,
      sse: false,
      formDelayMs: 900,
      refreshDelayMs: 200,
      listDelayMs: 100,
      bodyDelayMs: 100,
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    base = `http://127.0.0.1:${address.port}`;
  }, 30_000);

  afterAll(async () => {
    await app?.close();
  });

  it("signs in 20 times in a row with no retries", async () => {
    const env = { QA_EMAIL: SPA_EMAIL, QA_PASSWORD: SPA_PASSWORD };
    const recipe = {
      url: `${base}/sign-in`,
      fills: [
        { role: "textbox", name: "Email", env: "QA_EMAIL" },
        { role: "textbox", name: "Password", env: "QA_PASSWORD" },
      ],
      submit: "Sign In",
    };

    // One Chrome, a fresh context per run: each sign-in starts signed out and
    // gets its own token family, so runs go five at a time.
    const browser = await BrowserHandle.launch({ executablePath: CHROME as string });
    const signIn = async (run: number) => {
      const engine = await PlaywrightEngine.launch({ executablePath: CHROME as string, browser });
      try {
        await replayRecipe(recipe, engine, new Substrate(engine), env);
        return new URL(engine.url()).pathname;
      } catch (error) {
        return `run ${run + 1}: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        await engine.close();
      }
    };
    try {
      const landed: string[] = [];
      for (let batch = 0; batch < 4; batch += 1) {
        landed.push(
          ...(await Promise.all(
            Array.from({ length: 5 }, (_, index) => signIn(batch * 5 + index)),
          )),
        );
      }
      expect(landed).toEqual(Array.from({ length: 20 }, () => "/titles"));
    } finally {
      await browser.close();
    }
  }, 120_000);

  it("notices the app rotates its refresh token, and says so in the recipe", async () => {
    const out = join(mkdtempSync(join(tmpdir(), "portolan-rotate-")), "auth.json");
    const env = { QA_EMAIL: SPA_EMAIL, QA_PASSWORD: SPA_PASSWORD };
    const previous = { ...process.env };
    Object.assign(process.env, env);
    try {
      await runAuthLogin(
        {
          url: `${base}/sign-in`,
          out,
          recipe: {
            url: `${base}/sign-in`,
            fills: [
              { role: "textbox", name: "Email", env: "QA_EMAIL" },
              { role: "textbox", name: "Password", env: "QA_PASSWORD" },
            ],
            submit: "Sign In",
            wait_for: "/titles",
          },
          chrome: CHROME as string,
        },
        { log: () => undefined },
      );
    } finally {
      process.env = previous;
    }

    expect(readRecipe(out)).toMatchObject({ wait_for: "/titles", rotating: true });
    const saved = JSON.parse(readFileSync(out, "utf8")) as { cookies: Array<{ name: string }> };
    expect(saved.cookies.some((cookie) => cookie.name === "rt")).toBe(true);
  }, 60_000);
});

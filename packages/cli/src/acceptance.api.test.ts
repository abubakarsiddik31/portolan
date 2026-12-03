import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { qa, repo, startBackend, stopBackends, TOKEN } from "../../../test/support/notes-app.js";

/**
 * A fresh repo that holds only an OpenAPI file and a backend. The CLI is driven the way a
 * person or an agent would drive it, with Chrome made unavailable: nothing here may need it.
 */

const saved = { chrome: process.env.CHROME_PATH, token: process.env.QA_ADMIN_TOKEN };
afterEach(async () => {
  await stopBackends();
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

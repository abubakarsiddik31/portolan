import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findChrome } from "@abubakarsiddiik/substrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildSpaApp, SPA_EMAIL, SPA_PASSWORD } from "../../../bench/fixtures/spa/v1/app.js";

import { main } from "./cli.js";
import { loadConfig } from "./config.js";
import { runSiteDoctor } from "./doctor-site.js";

const CHROME = findChrome();
const ENABLED =
  CHROME !== undefined && (process.env.CI !== "true" || process.env.PORTOLAN_BROWSER_TESTS === "1");

describe.skipIf(!ENABLED)(
  "init, doctor --site, map auto on a signed-in SPA (#197 acceptance)",
  () => {
    let app: Awaited<ReturnType<typeof buildSpaApp>> | undefined;
    let base = "";
    let dir = "";

    beforeAll(async () => {
      // The long poll off: it holds every settle on a signed-in page for 5 s.
      app = await buildSpaApp({ formDelayMs: 600, refreshDelayMs: 200, longPoll: false });
      await app.listen({ port: 0, host: "127.0.0.1" });
      const address = app.server.address();
      if (address === null || typeof address === "string") throw new Error("no port");
      base = `http://127.0.0.1:${address.port}`;
      dir = mkdtempSync(join(tmpdir(), "portolan-doctor-spa-"));
      process.env.SPA_DOCTOR_EMAIL = SPA_EMAIL;
      process.env.SPA_DOCTOR_PASSWORD = SPA_PASSWORD;
    }, 30_000);

    afterAll(async () => {
      delete process.env.SPA_DOCTOR_EMAIL;
      delete process.env.SPA_DOCTOR_PASSWORD;
      await app?.close();
      if (dir.length > 0) rmSync(dir, { recursive: true, force: true });
    });

    it("signs in from a recipe init saved, lands signed in, and names the next command", async () => {
      const sink = { out: () => undefined, err: () => undefined };
      const init = [
        "init",
        dir,
        "--site",
        "spa",
        "--url",
        base,
        "--login",
        "/sign-in",
        "--fill",
        "textbox:Email=SPA_DOCTOR_EMAIL",
        "--fill",
        "textbox:Password=SPA_DOCTOR_PASSWORD",
        "--submit",
        "Sign In",
        "--wait-for",
        "/titles",
      ];
      expect(await main(init, sink)).toBe(0);

      const config = loadConfig(join(dir, ".portolan", "config.json"));
      const report = await runSiteDoctor({
        site: config.site,
        policiesDir: config.policies,
        ...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}),
        ...(config.storageState !== undefined ? { storageState: config.storageState } : {}),
        chrome: CHROME as string,
      });

      const byName = Object.fromEntries(report.checks.map((check) => [check.name, check]));
      expect(byName["sign-in"]?.status).toBe("ok");
      // The app's refresh cookie is single-use; doctor says so.
      expect(byName.session).toMatchObject({ status: "warn" });
      expect(byName.session?.detail).toContain("rotates its refresh token");
      expect(byName.page?.status).toBe("ok");
      expect(byName.page?.detail).toMatch(/^\/titles\?page=1: \d+ controls/);
      expect(byName.egress?.status).toBe("ok");
      expect(report.ok).toBe(true);
      expect(report.next).toBe(`portolan map auto --url ${base}`);
      // Nothing was written: doctor loads the app read-only.
      expect(app?.spa.writes).toEqual([]);
    }, 90_000);

    it("maps the whole app with map auto: every control mapped or excluded as a write", async () => {
      const lines: string[] = [];
      const sink = { out: (line: string) => void lines.push(line), err: () => undefined };
      const configPath = join(dir, ".portolan", "config.json");
      expect(await main(["map", "auto", "--config", configPath], sink)).toBe(0);

      const text = lines.join("\n");
      expect(text).toMatch(/spa: \d+ mapped, 0 missing, 1 excluded/);
      expect(text).toContain("publish   v1");
      expect(text).toContain('titles.button.new_title  "New Title"  sends POST /api/v1/titles');
      expect(existsSync(join(dir, ".portolan", "maps", "spa", "v1.json"))).toBe(true);
      // The write was refused in the browser, not sent: the app received none.
      expect(app?.spa.writes).toEqual([]);
    }, 600_000);

    it("records an opted-in write on the next map auto", async () => {
      const sink = { out: () => undefined, err: () => undefined };
      const configPath = join(dir, ".portolan", "config.json");
      const allow = ["policy", "allow-write", "--site", "spa", "New Title", "--config", configPath];
      expect(await main(allow, sink)).toBe(0);
      expect(await main(["map", "auto", "--config", configPath], sink)).toBe(0);

      // Recorded for real this time: the app received the write.
      expect(app?.spa.writes).toContain("POST /api/v1/titles");
      const ledger = JSON.parse(
        readFileSync(join(dir, ".portolan", "maps", "spa", "capabilities.json"), "utf8"),
      ) as { capabilities: Array<{ id: string; status: string }> };
      const newTitle = ledger.capabilities.find((item) => item.id === "titles.button.new_title");
      expect(newTitle?.status).not.toBe("excluded");
    }, 600_000);
  },
);

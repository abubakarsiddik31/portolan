import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FIXTURE_LLM_OPENAPI, FIXTURE_OPENAPI } from "../api/app.testkit.js";
import { loadOpenApi } from "../api/openapi.js";
import { apiInit } from "../api/project.js";
import { mergeQaConfig } from "../config.js";
import { designChange, designOperation, operationDiff, riskOf } from "./index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(spec = FIXTURE_OPENAPI) {
  const root = mkdtempSync(join(tmpdir(), "portolan-scope-"));
  dirs.push(root);
  writeFileSync(join(root, "openapi.yaml"), spec);
  return { root, config: mergeQaConfig(root, { database: ":memory:" }) };
}

const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd: root,
    stdio: "ignore",
  });

const spec = (() => {
  const { root } = project();
  return loadOpenApi(join(root, "openapi.yaml"));
})();
const op = (id: string) => spec.operations.find((item) => item.id === id) as never;
const ids = spec.operations.map((item) => item.id);

describe("design", () => {
  const design = designChange(spec, { added: ids, changed: [], removed: [] });
  const statements = (id: string) =>
    design.proposed
      .filter((item) => item.operation === id)
      .map((item) => item.class ?? item.technique);

  it("is deterministic: the same spec gives the same design", () => {
    expect(JSON.stringify(designChange(spec, { added: ids, changed: [], removed: [] }))).toBe(
      JSON.stringify(design),
    );
  });

  it("applies the techniques that fit each operation", () => {
    expect(statements("createItem")).toEqual(
      expect.arrayContaining(["happy", "invalid", "auth", "authz", "lifecycle"]),
    );
    expect(statements("updateItem")).toContain("idempotency");
    expect(statements("deleteItem")).toContain("idempotency");
    const llm = (() => {
      const { root } = project(FIXTURE_LLM_OPENAPI);
      return loadOpenApi(join(root, "openapi.yaml"));
    })();
    const streamed = designChange(llm, { added: ["chatStream"], changed: [], removed: [] });
    expect(streamed.proposed.map((item) => item.class)).toContain("stream");
    // a read with nothing to break has no invalid-input condition
    expect(statements("getMe")).not.toContain("invalid");
  });

  it("raises the risk for writes, auth paths, secret fields and object ids, and says why", () => {
    expect(riskOf(op("createToken")).level).not.toBe("low");
    expect(riskOf(op("createToken")).reasons.join(" ")).toMatch(/auth|secret/);
    expect(riskOf(op("getMe")).level).toBe("low");
    const high = ["createItem", "updateItem", "deleteItem"].map((id) => riskOf(op(id)).level);
    expect(high.every((level) => level !== "low")).toBe(true);
    const happy = designOperation(op("createItem"), true).find((item) => item.class === "happy");
    expect(happy?.statement).toContain("risk:");
  });

  it("adds the guideline checks the generated cases do not make", () => {
    const guideline = design.proposed.filter((item) => item.source === "guideline");
    expect(guideline.map((item) => item.statement).join("\n")).toMatch(/mass assignment/);
    expect(guideline.some((item) => item.technique === "exploratory")).toBe(true);
  });

  it("a removed operation gets a regression condition", () => {
    const removed = designChange(spec, { added: [], changed: [], removed: ["oldThing"] });
    expect(removed.proposed[0]).toMatchObject({ technique: "regression" });
    expect(removed.proposed[0]?.statement).toContain("oldThing");
  });
});

describe("operation diff", () => {
  it("is undefined without a spec, and from the generate state without git", async () => {
    const { config } = project();
    expect(operationDiff(config, "HEAD")).toBeUndefined();

    await apiInit(config, { spec: "openapi.yaml" });
    const first = operationDiff(config, "HEAD");
    // nothing was generated yet, so every operation is new to the project
    expect(first).toMatchObject({ source: "state" });
    expect(first?.added.length).toBe(ids.length);
  });

  it("reads the spec as committed at the base ref, so a change shows what it altered", async () => {
    const { root, config } = project();
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "openapi.yaml");
    git(root, "commit", "-q", "-m", "base");
    await apiInit(config, { spec: "openapi.yaml" });

    const edited = FIXTURE_OPENAPI.replace(
      "operationId: deleteItem",
      "operationId: deleteItemV2",
    ).replace("operationId: getMe", "operationId: getMe\n      summary: who am I now");
    writeFileSync(join(root, "openapi.yaml"), edited);

    const diff = operationDiff(config, "HEAD");
    expect(diff?.source).toBe("git");
    expect(diff?.added).toEqual(["deleteItemV2"]);
    expect(diff?.removed).toEqual(["deleteItem"]);
    expect(diff?.changed).toContain("getMe");
  });
});

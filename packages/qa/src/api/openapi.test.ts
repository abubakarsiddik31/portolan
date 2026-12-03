import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FIXTURE_OPENAPI } from "./app.testkit.js";
import { loadOpenApi, normalize, parseOpenApi } from "./openapi.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "portolan-openapi-"));
  dirs.push(dir);
  return dir;
}

describe("parseOpenApi", () => {
  it("flattens the fixture spec into operations", () => {
    const spec = parseOpenApi(FIXTURE_OPENAPI, "openapi.yaml");
    expect(spec.title).toBe("Fixture API");
    expect(spec.hints.latency_ms).toBe(2000);
    expect(spec.operations.map((op) => op.id).sort()).toEqual([
      "createItem",
      "createToken",
      "deleteItem",
      "getItem",
      "getMe",
      "listItems",
      "updateItem",
    ]);

    const create = spec.operations.find((op) => op.id === "createItem");
    expect(create?.secured).toBe(true);
    expect(create?.security).toEqual([{ kind: "bearer" }]);
    expect(create?.body?.schema).toMatchObject({ required: ["name"] });
    // $ref is expanded in a response schema too
    expect(create?.responses.find((r) => r.status === "201")?.schema).toMatchObject({
      required: ["id", "name"],
    });
  });

  it("an operation with `security: []` is not secured, and path params merge from the path item", () => {
    const spec = parseOpenApi(FIXTURE_OPENAPI, "openapi.yaml");
    expect(spec.operations.find((op) => op.id === "createToken")?.secured).toBe(false);
    const get = spec.operations.find((op) => op.id === "getItem");
    expect(get?.params).toEqual([
      { name: "id", in: "path", required: true, schema: { type: "string" } },
    ]);
    expect(get?.body).toBeUndefined();
  });

  it("reads a form body and marks it as a form", () => {
    const spec = parseOpenApi(FIXTURE_OPENAPI, "openapi.yaml");
    expect(spec.operations.find((op) => op.id === "createToken")?.body).toMatchObject({
      form: true,
      required: true,
    });
  });

  it("reads JSON as well as YAML", () => {
    const spec = parseOpenApi(
      JSON.stringify({
        openapi: "3.1.0",
        info: { title: "j" },
        paths: { "/x": { get: { responses: { "200": { description: "ok" } } } } },
      }),
      "x.json",
    );
    expect(spec.operations[0]).toMatchObject({
      id: "get_x",
      method: "GET",
      path: "/x",
      secured: false,
    });
  });

  it("refuses Swagger 2, a non-OpenAPI file, and an unsupported version with a fix", () => {
    expect(() => parseOpenApi("swagger: '2.0'\npaths: {}", "s.yaml")).toThrow(/Swagger 2.0/);
    expect(() => parseOpenApi("hello: world", "h.yaml")).toThrow(/no "openapi" field/);
    expect(() => parseOpenApi("openapi: 4.0.0\npaths: {}", "n.yaml")).toThrow(/not supported/);
    expect(() => parseOpenApi("[1, 2]", "a.yaml")).toThrow(/expected an object/);
  });

  it("lists an operation it cannot test instead of dropping it", () => {
    const spec = parseOpenApi(
      `openapi: 3.0.0
info: { title: t }
paths:
  /upload:
    post:
      requestBody:
        content:
          multipart/form-data:
            schema: { type: object }
      responses: { "200": { description: ok } }
  /c:
    get:
      parameters:
        - { name: sid, in: cookie, schema: { type: string } }
      responses: { "200": { description: ok } }
  /ok:
    get:
      responses: { "200": { description: ok } }`,
      "u.yaml",
    );
    expect(spec.operations.map((op) => op.id)).toEqual(["get_ok"]);
    expect(spec.skipped.map((s) => s.reason)).toEqual([
      expect.stringContaining("multipart/form-data"),
      expect.stringContaining("cookie parameter"),
    ]);
  });

  it("ends on a recursive schema instead of looping", () => {
    const spec = parseOpenApi(
      `openapi: 3.0.0
info: { title: t }
paths:
  /tree:
    get:
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Node" }
components:
  schemas:
    Node:
      type: object
      properties:
        child: { $ref: "#/components/schemas/Node" }`,
      "t.yaml",
    );
    const schema = spec.operations[0]?.responses[0]?.schema as { properties: { child: unknown } };
    expect(schema.properties.child).toEqual({});
  });

  it("follows a $ref into a relative file, and refuses a URL", () => {
    const dir = tmp();
    mkdirSync(join(dir, "schemas"));
    writeFileSync(
      join(dir, "schemas", "pet.yaml"),
      "type: object\nrequired: [name]\nproperties:\n  name: { type: string }\n",
    );
    writeFileSync(
      join(dir, "api.yaml"),
      `openapi: 3.0.0
info: { title: t }
paths:
  /pets:
    post:
      requestBody:
        content:
          application/json:
            schema: { $ref: "./schemas/pet.yaml" }
      responses: { "201": { description: ok } }`,
    );
    expect(loadOpenApi(join(dir, "api.yaml")).operations[0]?.body?.schema).toMatchObject({
      required: ["name"],
    });

    expect(() =>
      parseOpenApi(
        `openapi: 3.0.0
info: { title: t }
paths:
  /p:
    post:
      requestBody:
        content:
          application/json:
            schema: { $ref: "https://example.com/pet.json" }
      responses: { "201": { description: ok } }`,
        "u.yaml",
      ),
    ).toThrow(/URL/);
  });

  it("an unreadable file is a spec_error", () => {
    expect(() => loadOpenApi("/nonexistent/openapi.yaml")).toThrow(/cannot read/);
  });

  it("changing one operation changes only its hash", () => {
    const a = parseOpenApi(FIXTURE_OPENAPI, "o.yaml");
    const b = parseOpenApi(FIXTURE_OPENAPI.replace("maxLength: 50", "maxLength: 60"), "o.yaml");
    const changed = a.operations
      .filter((op, i) => op.sha !== b.operations[i]?.sha)
      .map((op) => op.id);
    expect(changed.sort()).toEqual(["createItem", "updateItem"]);
  });

  it("security: an operation with its own requirement uses that scheme", () => {
    const spec = parseOpenApi(
      `openapi: 3.0.0
info: { title: t }
paths:
  /k:
    get:
      security: [{ key: [] }]
      responses: { "200": { description: ok } }
components:
  securitySchemes:
    key: { type: apiKey, in: header, name: X-Api-Key }`,
      "k.yaml",
    );
    expect(spec.operations[0]?.security).toEqual([{ kind: "header", name: "X-Api-Key" }]);
  });
});

describe("normalize", () => {
  it("turns 3.0 nullable and boolean exclusive bounds into JSON Schema", () => {
    expect(normalize({ type: "string", nullable: true })).toEqual({ type: ["string", "null"] });
    expect(normalize({ type: "integer", minimum: 0, exclusiveMinimum: true })).toEqual({
      type: "integer",
      exclusiveMinimum: 0,
    });
  });

  it("does not treat a property named nullable as the keyword, nor rewrite enum values", () => {
    expect(
      normalize({
        type: "object",
        properties: { nullable: { type: "string" } },
        required: ["nullable"],
      }),
    ).toEqual({
      type: "object",
      properties: { nullable: { type: "string" } },
      required: ["nullable"],
    });
    expect(normalize({ enum: [{ nullable: true }] })).toEqual({ enum: [{ nullable: true }] });
  });
});

describe("what a $ref may read", () => {
  const withRef = (ref: string) => `openapi: 3.0.3
info: { title: T, version: "1" }
paths:
  /a:
    get:
      operationId: a
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema: { $ref: "${ref}" }
`;

  it("reads a file beside the spec", () => {
    const dir = tmp();
    writeFileSync(join(dir, "shared.yaml"), "type: object\n");
    writeFileSync(join(dir, "openapi.yaml"), withRef("shared.yaml"));
    expect(loadOpenApi(join(dir, "openapi.yaml")).operations).toHaveLength(1);
  });

  it("refuses a file outside the spec's folder, and a file that is not JSON or YAML", () => {
    const dir = tmp();
    mkdirSync(join(dir, "spec"));
    writeFileSync(join(dir, "secret.yaml"), "token: abc\n");
    writeFileSync(join(dir, "spec", "notes.txt"), "x");
    writeFileSync(join(dir, "spec", "up.yaml"), withRef("../secret.yaml"));
    writeFileSync(join(dir, "spec", "abs.yaml"), withRef(join(dir, "secret.yaml")));
    writeFileSync(join(dir, "spec", "txt.yaml"), withRef("notes.txt"));
    for (const name of ["up", "abs", "txt"]) {
      expect(() => loadOpenApi(join(dir, "spec", `${name}.yaml`))).toThrow(
        /leaves the spec's folder/,
      );
    }
  });

  it("a parse error does not quote the file, which may not be a spec at all", () => {
    expect(() => parseOpenApi("[default]\naws_access_key_id = AKIAEXAMPLE\n", "creds")).toThrow(
      /not valid JSON or YAML/,
    );
    try {
      parseOpenApi("[default]\naws_access_key_id = AKIAEXAMPLE\n", "creds");
    } catch (error) {
      expect((error as Error).message).not.toContain("AKIAEXAMPLE");
    }
  });

  it("stops a spec whose shared schemas multiply out instead of hanging", () => {
    const schemas: string[] = [];
    for (let level = 0; level < 24; level += 1) {
      const next = `{ $ref: "#/components/schemas/L${level + 1}" }`;
      schemas.push(`    L${level}: { type: object, properties: { a: ${next}, b: ${next} } }`);
    }
    schemas.push("    L24: { type: string }");
    const text = `openapi: 3.0.3
info: { title: T, version: "1" }
paths:
  /a:
    get:
      operationId: a
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema: { $ref: "#/components/schemas/L0" }
components:
  schemas:
${schemas.join("\n")}
`;
    expect(() => parseOpenApi(text, "big.yaml")).toThrow(/too large to expand/);
  });
});

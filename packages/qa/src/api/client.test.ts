import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { QaError } from "../errors.js";
import { type FixtureApp, startFixtureApp, TEST_TOKEN } from "./app.testkit.js";
import { MAX_BODY_BYTES, sendRequest } from "./client.js";

let app: FixtureApp;
beforeAll(async () => {
  app = await startFixtureApp();
});
afterAll(async () => {
  await app.close();
});

const auth = { authorization: `Bearer ${TEST_TOKEN}` };

describe("sendRequest", () => {
  it("returns status, lowercased headers, text and parsed JSON", async () => {
    const result = await sendRequest({
      method: "GET",
      url: `${app.baseUrl}/me`,
      headers: auth,
      timeoutMs: 2_000,
    });
    expect(result.status).toBe(200);
    expect(result.headers["content-type"]).toContain("json");
    expect(result.json).toEqual({ id: "u1", name: "Admin" });
    expect(result.ms).toBeGreaterThanOrEqual(result.ttfbMs);
  });

  it("returns a 4xx as a response, not an error", async () => {
    const result = await sendRequest({
      method: "GET",
      url: `${app.baseUrl}/me`,
      headers: {},
      timeoutMs: 2_000,
    });
    expect(result.status).toBe(401);
  });

  it("does not follow a redirect", async () => {
    const result = await sendRequest({
      method: "GET",
      url: `${app.baseUrl}/redirect`,
      headers: {},
      timeoutMs: 2_000,
    });
    expect(result.status).toBe(302);
    expect(result.headers.location).toBe("http://other.example/x");
  });

  it("sends a JSON body", async () => {
    await sendRequest({
      method: "POST",
      url: `${app.baseUrl}/items`,
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ name: "pen" }),
      timeoutMs: 2_000,
    });
    expect(app.items.size).toBeGreaterThan(0);
  });

  it("calls a refused connection a harness error", async () => {
    // A port that was open a moment ago and is now closed.
    const closed = await startFixtureApp();
    const url = closed.baseUrl;
    await closed.close();

    const error = await sendRequest({
      method: "GET",
      url: `${url}/x`,
      headers: {},
      timeoutMs: 2_000,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QaError);
    expect((error as QaError).code).toBe("harness_error");
  });

  it("times out a read as timeout and a write as unknown_outcome", async () => {
    const read = await sendRequest({
      method: "GET",
      url: `${app.baseUrl}/hang`,
      headers: {},
      timeoutMs: 100,
    }).catch((e: unknown) => e);
    expect((read as QaError).code).toBe("timeout");

    const write = await sendRequest({
      method: "POST",
      url: `${app.baseUrl}/hang`,
      headers: {},
      body: "{}",
      timeoutMs: 100,
    }).catch((e: unknown) => e);
    expect((write as QaError).code).toBe("unknown_outcome");
    expect((write as QaError).message).toContain("not retried");
  });

  it("caps the body it reads", async () => {
    const big = "x".repeat(MAX_BODY_BYTES + 10);
    const fake = async () =>
      new Response(big, { status: 200, headers: { "content-type": "text/plain" } });
    const result = await sendRequest({
      method: "GET",
      url: "http://x.test/",
      headers: {},
      timeoutMs: 1_000,
      fetchImpl: fake as unknown as typeof fetch,
    });
    expect(result.truncated).toBe(true);
    expect(result.bodyText.length).toBe(MAX_BODY_BYTES);
  });
});

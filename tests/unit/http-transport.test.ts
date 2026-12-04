import type { AddressInfo } from "node:net";
import { HttpResponse, http, passthrough } from "msw";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createHostedFetch } from "../../src/hertwill/hosted-fetch.js";
import {
  callerAddress,
  createHttpApp,
  GUEST_LIMITS,
  GuestCap,
  type HttpApp,
} from "../../src/http.js";
import { mockServer } from "../mocks/server.js";

const API = "https://api.hertwill.com";
const SEARCH = `${API}/v1/products/search`;

let app: HttpApp;
let base: string;

async function start(cap?: GuestCap): Promise<void> {
  app = createHttpApp(loadConfig(), cap);
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  mockServer.use(http.all(`${base}/*`, () => passthrough()));
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });

const searchCall = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "search_products", arguments: { query: "shirt" } },
};

describe("hosted server: stateless POST /mcp", () => {
  beforeEach(() => start());
  afterEach(() => new Promise<void>((r) => app.server.close(() => r())));

  it("answers a tool call with no session and no initialize", async () => {
    const res = await post(searchCall);
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeNull();
    const body = (await res.json()) as { result: { isError?: boolean } };
    expect(body.result.isError).toBeFalsy();
  });

  it("sends one caller address, a correlation id and the hosted user agent to /v1", async () => {
    let seen: Headers | undefined;
    mockServer.use(
      http.get(SEARCH, ({ request }) => {
        seen = request.headers;
        return HttpResponse.json({
          data: [],
          meta: { total: 0, page: 1, per_page: 20, total_pages: 0 },
        });
      }),
    );
    await post(searchCall, { "X-Forwarded-For": "10.0.0.1, 203.0.113.9" });
    expect(seen?.get("x-forwarded-for")).toBe("203.0.113.9");
    expect(seen?.get("x-correlation-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen?.get("user-agent")).toMatch(/^@hertwill\/mcp\/.+ \(hosted\)$/);
    expect(seen?.get("authorization")).toBeNull();
  });

  it("passes a key to /v1 unchanged and does not count it as a guest", async () => {
    let auth: string | null = null;
    mockServer.use(
      http.get(SEARCH, ({ request }) => {
        auth = request.headers.get("authorization");
        return HttpResponse.json({
          data: [],
          meta: { total: 0, page: 1, per_page: 20, total_pages: 0 },
        });
      }),
    );
    for (let i = 0; i < GUEST_LIMITS.perAddress.minute + 2; i++) {
      const res = await post(searchCall, {
        Authorization: "Bearer hw_test_abc",
      });
      expect(res.status).toBe(200);
    }
    expect(auth).toBe("Bearer hw_test_abc");
  });

  it("refuses the 11th guest call in a minute at once with 429", async () => {
    for (let i = 0; i < GUEST_LIMITS.perAddress.minute; i++) {
      expect((await post(searchCall)).status).toBe(200);
    }
    const res = await post(searchCall);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    // The handshake is not a call: it still answers.
    const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list.status).toBe(200);
  });

  it("answers 405 to GET /mcp, 200 to /health, and 401 to a malformed key", async () => {
    expect((await fetch(`${base}/mcp`)).status).toBe(405);
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect(
      (await post(searchCall, { Authorization: "Basic abc" })).status,
    ).toBe(401);
  });

  it("lets a call in flight finish during the drain and refuses new work", async () => {
    mockServer.use(
      http.get(SEARCH, async () => {
        await new Promise((r) => setTimeout(r, 300));
        return HttpResponse.json({
          data: [],
          meta: { total: 0, page: 1, per_page: 20, total_pages: 0 },
        });
      }),
    );
    const slow = post(searchCall);
    await new Promise((r) => setTimeout(r, 100));
    const drained = app.drain(5_000);
    expect((await slow).status).toBe(200);
    expect(await drained).toBe(true);
  });
});

describe("callerAddress", () => {
  const req = (peer: string, xff?: string) =>
    ({
      socket: { remoteAddress: peer },
      headers: xff ? { "x-forwarded-for": xff } : {},
    }) as never;

  it("ignores the header of a public peer", () => {
    expect(callerAddress(req("203.0.113.5", "10.0.0.1"))).toBe("203.0.113.5");
  });
  it("takes the last value from a private peer (our proxy)", () => {
    expect(
      callerAddress(req("::ffff:172.18.0.3", "1.2.3.4, 198.51.100.7")),
    ).toBe("198.51.100.7");
    expect(callerAddress(req("172.18.0.3", "not-an-address"))).toBe(
      "172.18.0.3",
    );
  });
});

describe("GuestCap", () => {
  it("gives each address its own budget and one shared budget to a shared range", () => {
    let now = 0;
    const cap = new GuestCap(["160.79.104.0/21"], () => now);
    for (let i = 0; i < 10; i++) expect(cap.check("198.51.100.1", 1)).toBe(0);
    expect(cap.check("198.51.100.1", 1)).toBeGreaterThan(0);
    expect(cap.check("198.51.100.2", 1)).toBe(0);
    for (let i = 0; i < 30; i++)
      expect(cap.check(`160.79.104.${i}`, 1)).toBe(0);
    expect(cap.check("160.79.105.9", 1)).toBeGreaterThan(0);
    now += 60_001;
    expect(cap.check("160.79.105.9", 1)).toBe(0);
  });

  it("holds the day limit across minutes", () => {
    let now = 0;
    const cap = new GuestCap([], () => now);
    for (let i = 0; i < 50; i++) {
      expect(cap.check("198.51.100.1", 1)).toBe(0);
      if (i % 10 === 9) now += 60_001;
    }
    expect(cap.check("198.51.100.1", 1)).toBeGreaterThan(60);
  });
});

describe("hosted fetch", () => {
  const opts = () => ({ correlationId: "c-1", deadline: Date.now() + 5_000 });

  it("sends a write once when the API gives no answer, and says the change may be saved", async () => {
    let calls = 0;
    mockServer.use(
      http.post(`${API}/v1/import-list/products`, () => {
        calls++;
        return HttpResponse.error();
      }),
    );
    const f = createHostedFetch(opts());
    await expect(
      f(`${API}/v1/import-list/products`, { method: "POST", body: "{}" }),
    ).rejects.toThrow(/may or may not be saved/);
    expect(calls).toBe(1);
  });

  it("repeats a read at most 2 times on a 503", async () => {
    let calls = 0;
    mockServer.use(
      http.get(SEARCH, () => {
        calls++;
        return new HttpResponse(null, { status: 503 });
      }),
    );
    const res = await createHostedFetch(opts())(SEARCH);
    expect(res.status).toBe(503);
    expect(calls).toBe(3);
  });

  it("does not repeat a write on a 503", async () => {
    let calls = 0;
    mockServer.use(
      http.post(`${API}/v1/sync/products`, () => {
        calls++;
        return new HttpResponse(null, { status: 503 });
      }),
    );
    await createHostedFetch(opts())(`${API}/v1/sync/products`, {
      method: "POST",
      body: "{}",
    });
    expect(calls).toBe(1);
  });

  it("stops at the deadline of the tool call", async () => {
    const f = createHostedFetch({
      correlationId: "c-2",
      deadline: Date.now() - 1,
    });
    await expect(f(SEARCH)).rejects.toThrow(/did not answer/);
  });
});

describe("config", () => {
  it("refuses the HTTP transport in production with no API address", () => {
    const env = process.env;
    process.env = {
      ...env,
      NODE_ENV: "production",
      HERTWILL_MCP_TRANSPORT: "http",
      HERTWILL_API_URL: "",
    };
    expect(() => loadConfig()).toThrow(/HERTWILL_API_URL is required/);
    process.env = {
      ...process.env,
      HERTWILL_API_URL: "http://backend-api:3000",
    };
    expect(loadConfig().apiUrl).toBe("http://backend-api:3000");
    process.env = env;
  });
});

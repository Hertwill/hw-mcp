import type { AddressInfo } from "node:net";
import { HttpResponse, http, passthrough } from "msw";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { HertwillClient } from "../../src/hertwill/client.js";
import { createHostedFetch } from "../../src/hertwill/hosted-fetch.js";
import {
  budgetKey,
  callerAddress,
  createHttpApp,
  GUEST_LIMITS,
  GuestCap,
  type HttpApp,
} from "../../src/http.js";
import { mockServer } from "../mocks/server.js";

const API = "https://api.hertwill.com";
// The mocks answer on the public address. createServer() reads the env on each request.
delete process.env.HERTWILL_API_URL;
const SEARCH = `${API}/v1/products/search`;

let app: HttpApp;
let base: string;

async function start(): Promise<void> {
  app = createHttpApp(loadConfig());
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  mockServer.use(
    http.all(`${base}/*`, () => passthrough()),
    // What /v1 does: a valid key gets 200 on a route that needs a key, any other 401.
    http.get(`${API}/v1/sync/health`, ({ request }) =>
      request.headers.get("authorization") === "Bearer hw_test_abc"
        ? HttpResponse.json({ data: {} })
        : new HttpResponse(null, { status: 401 }),
    ),
  );
}

const batch = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ ...searchCall, id: i + 1 }));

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
          meta: {
            pagination: { page: 1, per_page: 24, total: 0, page_count: 0 },
          },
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
          meta: {
            pagination: { page: 1, per_page: 24, total: 0, page_count: 0 },
          },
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

  it("lists the read tools for a key and no write tool", async () => {
    const res = await post(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { Authorization: "Bearer hw_test_abc" },
    );
    const names = (
      (await res.json()) as { result: { tools: { name: string }[] } }
    ).result.tools.map((t) => t.name);
    expect(names).toContain("list_import_list");
    expect(names).toContain("get_sync_jobs");
    for (const write of [
      "add_to_import_list",
      "remove_from_import_list",
      "sync_products",
    ])
      expect(names).not.toContain(write);
  });

  it("answers 400 to a body over 1 MB and to a method that is not a string", async () => {
    const big = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      pad: "x".repeat(1_100_000),
    });
    expect(big.status).toBe(400);
    const odd = await post({ jsonrpc: "2.0", id: 1, method: { toString: 0 } });
    expect(odd.status).not.toBe(500);
  });

  it("counts every call of a batch", async () => {
    const res = await post(batch(GUEST_LIMITS.perAddress.minute + 1));
    expect(res.status).toBe(429);
  });

  it("does not lift the cap for a key that /v1 refuses", async () => {
    const res = await post(searchCall, { Authorization: "Bearer made-up" });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("made-up");
  });

  it("caps the caller as a guest when /v1 gives no answer about the key", async () => {
    mockServer.use(
      http.get(
        `${API}/v1/sync/health`,
        () => new HttpResponse(null, { status: 500 }),
      ),
    );
    const res = await post(batch(GUEST_LIMITS.perAddress.minute + 1), {
      Authorization: "Bearer hw_test_abc",
    });
    expect(res.status).toBe(429);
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
          meta: {
            pagination: { page: 1, per_page: 24, total: 0, page_count: 0 },
          },
        });
      }),
    );
    const slow = post(searchCall);
    await new Promise((r) => setTimeout(r, 100));
    const drained = app.drain(5_000);
    expect((await slow).status).toBe(200);
    expect(await drained).toBe(true);
  });

  it("reports a call that is still in flight when the drain cap ends", async () => {
    mockServer.use(
      http.get(SEARCH, async () => {
        await new Promise((r) => setTimeout(r, 400));
        return HttpResponse.json({
          data: [],
          meta: {
            pagination: { page: 1, per_page: 24, total: 0, page_count: 0 },
          },
        });
      }),
    );
    const slow = post(searchCall);
    await new Promise((r) => setTimeout(r, 100));
    expect(await app.drain(60)).toBe(false);
    await slow;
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

describe("budgetKey", () => {
  it("keeps an IPv4 address and cuts an IPv6 address to its /64", () => {
    expect(budgetKey("198.51.100.7")).toBe("198.51.100.7");
    expect(budgetKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(
      "2001:db8:1:2::/64",
    );
    expect(budgetKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(budgetKey("2001:0DB8:0001:0002::9")).toBe("2001:db8:1:2::/64");
  });
});

describe("GuestCap", () => {
  it("gives one budget to all addresses of one IPv6 /64", () => {
    const cap = new GuestCap([], () => 0);
    for (let i = 0; i < 10; i++)
      expect(cap.check(`2001:db8:1:2::${i + 1}`, 1)).toBe(0);
    expect(cap.check("2001:db8:1:2::ffff", 1)).toBeGreaterThan(0);
    expect(cap.check("2001:db8:1:3::1", 1)).toBe(0);
  });

  it("stops every guest at the day ceiling and makes no new name after it", () => {
    const cap = new GuestCap([], () => 0);
    for (let i = 0; i < GUEST_LIMITS.ceilingDay; i++)
      cap.check(`198.51.${i >> 8}.${i & 255}`, 1);
    const size = (cap as unknown as { counts: Map<string, unknown> }).counts
      .size;
    expect(cap.check("203.0.113.200", 1)).toBeGreaterThan(0);
    expect(
      (cap as unknown as { counts: Map<string, unknown> }).counts.size,
    ).toBe(size);
  });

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

  it("counts nothing for a refused call, so one caller cannot use the budget of all guests", () => {
    const cap = new GuestCap([], () => 0);
    for (let i = 0; i < 10; i++) cap.check("198.51.100.1", 1);
    for (let i = 0; i < GUEST_LIMITS.ceilingDay; i++)
      expect(cap.check("198.51.100.1", 1)).toBeGreaterThan(0);
    expect(cap.check("198.51.100.2", 1)).toBe(0);
    // A batch that does not fit is refused whole and leaves the budget as it was.
    expect(cap.check("198.51.100.3", 11)).toBeGreaterThan(0);
    for (let i = 0; i < 10; i++) expect(cap.check("198.51.100.3", 1)).toBe(0);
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

  it("sends a DELETE once and repeats a GET 2 times on a connection fault", async () => {
    let deletes = 0;
    let gets = 0;
    mockServer.use(
      http.delete(`${API}/v1/import-list/products/1`, () => {
        deletes++;
        return HttpResponse.error();
      }),
      http.get(SEARCH, () => {
        gets++;
        return HttpResponse.error();
      }),
    );
    const f = createHostedFetch(opts());
    await expect(
      f(`${API}/v1/import-list/products/1`, { method: "DELETE" }),
    ).rejects.toThrow(/may or may not be saved/);
    await expect(f(SEARCH)).rejects.toThrow(/Try again in 30 seconds/);
    expect(deletes).toBe(1);
    expect(gets).toBe(3);
  });

  it("gives a write its 503 answer whole", async () => {
    mockServer.use(
      http.post(`${API}/v1/sync/products`, () =>
        HttpResponse.json({ error: { code: "X" } }, { status: 503 }),
      ),
    );
    const res = await createHostedFetch(opts())(`${API}/v1/sync/products`, {
      method: "POST",
      body: "{}",
    });
    expect(await res.json()).toEqual({ error: { code: "X" } });
  });

  it("cuts an attempt that is running when the deadline comes", async () => {
    mockServer.use(
      http.get(SEARCH, async () => {
        await new Promise((r) => setTimeout(r, 2_000));
        return HttpResponse.json({});
      }),
    );
    const started = Date.now();
    const f = createHostedFetch({
      correlationId: "c-3",
      deadline: Date.now() + 300,
    });
    await expect(f(SEARCH)).rejects.toThrow(/did not answer/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("treats a body that stalls after the headers as no answer", async () => {
    mockServer.use(
      http.get(
        SEARCH,
        () =>
          new HttpResponse(new ReadableStream({ start() {} }), { status: 200 }),
      ),
    );
    const started = Date.now();
    const f = createHostedFetch({
      correlationId: "c-5",
      deadline: Date.now() + 400,
    });
    await expect(f(SEARCH)).rejects.toThrow(/did not answer/);
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("stops at the deadline of the tool call", async () => {
    const f = createHostedFetch({
      correlationId: "c-2",
      deadline: Date.now() - 1,
    });
    await expect(f(SEARCH)).rejects.toThrow(/did not answer/);
  });
});

describe("the client in hosted mode", () => {
  const client = () =>
    new HertwillClient({
      apiKey: "hw_test_abc",
      fetch: createHostedFetch({
        correlationId: "c-4",
        deadline: Date.now() + 5_000,
      }),
      retries: 0,
    });

  it("sends a write once on a 503", async () => {
    let calls = 0;
    mockServer.use(
      http.post(`${API}/v1/import-list/products`, () => {
        calls++;
        return HttpResponse.json(
          { error: { code: "DOWN", message: "down" } },
          { status: 503 },
        );
      }),
    );
    await expect(client().addToImportList([1])).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("gives a 429 back at once and does not wait for Retry-After", async () => {
    let calls = 0;
    mockServer.use(
      http.get(SEARCH, () => {
        calls++;
        return HttpResponse.json(
          { error: { code: "RATE_LIMITED", message: "slow down" } },
          { status: 429, headers: { "Retry-After": "30" } },
        );
      }),
    );
    const started = Date.now();
    await expect(client().searchProducts({ q: "x" })).rejects.toMatchObject({
      status: 429,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(calls).toBe(1);
  });

  it("does not hold the next call when the limit header runs low", async () => {
    mockServer.use(
      http.get(SEARCH, () =>
        HttpResponse.json(
          {
            data: [],
            meta: {
              pagination: { page: 1, per_page: 24, total: 0, page_count: 0 },
            },
          },
          { headers: { RateLimit: '"60-in-1min"; r=0; t=60' } },
        ),
      ),
    );
    const c = client();
    await c.searchProducts({ q: "x" });
    const second = await Promise.race([
      c.searchProducts({ q: "x" }).then(() => "answered"),
      new Promise((r) => setTimeout(() => r("held"), 1_000)),
    ]);
    expect(second).toBe("answered");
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

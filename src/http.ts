import { createHash, randomUUID } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { BlockList, isIP } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Config } from "./config.js";
import { createHostedFetch } from "./hertwill/hosted-fetch.js";
import { logger } from "./logger.js";
import { createServer as createMcpServer } from "./server.js";

/** The whole tool call, with every call to `/v1` inside it. */
const TOOL_CALL_MS = 25_000;
/** Longer than a tool call, shorter than the container's `stop_grace_period: 30s`. Change both together. */
const DRAIN_CAP_MS = 28_000;
const MAX_BODY_BYTES = 1_048_576;
const MINUTE = 60_000;
const DAY = 86_400_000;

/** Guest budgets (Roland, 2026-12-04). A call = one `tools/call` or `resources/read` message. */
export const GUEST_LIMITS = {
  perAddress: { minute: 10, day: 50 },
  /** All guests of a sender that forwards no address and no user id (Claude.ai). */
  shared: { minute: 30, day: 2_000 },
  /** All guests together. Reaching it logs `guest_ceiling_reached`. */
  ceilingDay: 5_000,
};
const COUNTED_METHODS = new Set(["tools/call", "resources/read"]);
/**
 * Anthropic's outbound ranges (https://platform.claude.com/docs/en/api/ip-addresses,
 * read 2026-12-04). Claude forwards no address and no user id, so its guests
 * share one budget. A range that is missing here only gives those guests the
 * smaller per-address budget.
 */
const SHARED_GUEST_RANGES = ["160.79.104.0/21", "153.61.208.0/20"];

// Loopback and private peers are our own proxy (Caddy); the same rule as
// backend-api's trustProxy.ts.
const privatePeers = new BlockList();
privatePeers.addSubnet("127.0.0.0", 8);
privatePeers.addSubnet("10.0.0.0", 8);
privatePeers.addSubnet("172.16.0.0", 12);
privatePeers.addSubnet("192.168.0.0", 16);
privatePeers.addAddress("::1", "ipv6");
privatePeers.addSubnet("fc00::", 7, "ipv6");

const family = (ip: string) => (isIP(ip) === 6 ? "ipv6" : "ipv4");
const plain = (ip: string | undefined) => (ip ?? "").replace(/^::ffff:/, "");

/**
 * The caller's address. Behind Caddy the peer is private and Caddy states the
 * caller in `X-Forwarded-For` (it ignores a value the caller sent). A public
 * peer is the caller itself, and its header is never read.
 */
export function callerAddress(req: IncomingMessage): string | undefined {
  const peer = plain(req.socket.remoteAddress);
  if (!isIP(peer)) return undefined;
  if (!privatePeers.check(peer, family(peer))) return peer;
  const stated = plain(
    String(req.headers["x-forwarded-for"] ?? "")
      .split(",")
      .pop()
      ?.trim(),
  );
  return isIP(stated) ? stated : peer;
}

/**
 * The name a guest's budget is kept under. An IPv6 caller owns a whole /64
 * (2^64 addresses), so the budget is per /64, not per address.
 */
export function budgetKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::")
    ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t]
    : h;
  return `${groups
    .slice(0, 4)
    .map((g) => g.toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

const KEY_VALID_MS = 5 * MINUTE;
const KEY_REFUSED_MS = MINUTE;

/**
 * Asks `/v1` if a key is valid, and remembers the answer for a few minutes.
 *
 * Needed because `/v1` serves a wrong key on its public routes as a guest: with
 * no check, `Authorization: Bearer x` would pass the guest cap.
 * true = valid, false = refused, undefined = the API gave no clear answer.
 * ponytail: `GET /v1/sync/health` is the cheapest route that needs a key.
 * Replace it with `GET /v1/me` when that exists.
 */
export function createKeyCheck(apiUrl: string) {
  const now = Date.now;
  const seen = new Map<string, { valid: boolean; until: number }>();
  return async (
    key: string,
    callerIp: string | undefined,
    correlationId: string,
  ): Promise<boolean | undefined> => {
    const id = createHash("sha256").update(key).digest("base64");
    const known = seen.get(id);
    if (known && known.until > now()) return known.valid;
    let valid: boolean | undefined;
    try {
      const res = await createHostedFetch({
        callerIp,
        correlationId,
        deadline: now() + 5_000,
      })(`${apiUrl}/v1/sync/health`, {
        headers: {
          Authorization: `Bearer ${key}`,
          "User-Agent": "@hertwill/mcp-keycheck",
        },
      });
      // Not awaited: the answer is the status, and a body that never ends must not hold the request.
      res.body?.cancel().catch(() => {});
      if (res.status === 200) valid = true;
      else if (res.status === 401 || res.status === 403) valid = false;
    } catch {
      // No answer: hosted-fetch logged it. The caller is capped as a guest.
    }
    if (valid !== undefined) {
      if (seen.size > 10_000) seen.clear();
      seen.set(id, {
        valid,
        until: now() + (valid ? KEY_VALID_MS : KEY_REFUSED_MS),
      });
    }
    return valid;
  };
}

/**
 * Fixed-window counters in memory.
 * ponytail: one process, and a restart resets every count. A second instance
 * needs a shared store (Redis).
 */
export class GuestCap {
  private counts = new Map<string, { n: number; resetAt: number }>();
  private shared = new BlockList();

  private now: () => number;

  constructor(sharedRanges: string[], now: () => number = Date.now) {
    this.now = now;
    for (const range of sharedRanges) {
      const [net, bits] = range.split("/");
      this.shared.addSubnet(net, Number(bits), family(net));
    }
  }

  private take(key: string, limit: number, windowMs: number): number {
    const now = this.now();
    let c = this.counts.get(key);
    if (!c || c.resetAt <= now) {
      c = { n: 0, resetAt: now + windowMs };
      this.counts.set(key, c);
    }
    c.n += 1;
    return c.n > limit ? Math.ceil((c.resetAt - now) / 1000) : 0;
  }

  /** Counts `calls` guest calls. Returns 0 when allowed, else the seconds to wait. */
  check(ip: string | undefined, calls: number): number {
    const now = this.now();
    // Bounded: past the ceiling no new name is made, so a day holds at most
    // 2 names for each allowed call.
    if (this.counts.size > 20_000) {
      for (const [k, c] of this.counts)
        if (c.resetAt <= now) this.counts.delete(k);
    }
    const shared = ip !== undefined && this.shared.check(ip, family(ip));
    const who = shared ? "shared" : ip ? budgetKey(ip) : "unknown";
    const limits = shared ? GUEST_LIMITS.shared : GUEST_LIMITS.perAddress;
    let waitSeconds = 0;
    for (let i = 0; i < calls; i++) {
      const ceiling = this.take("d:all", GUEST_LIMITS.ceilingDay, DAY);
      if (ceiling) {
        if (this.counts.get("d:all")?.n === GUEST_LIMITS.ceilingDay + 1)
          logger.error(
            { event: "guest_ceiling_reached", limit: GUEST_LIMITS.ceilingDay },
            "guest_ceiling_reached",
          );
        return ceiling;
      }
      waitSeconds = Math.max(
        waitSeconds,
        this.take(`m:${who}`, limits.minute, MINUTE),
        this.take(`d:${who}`, limits.day, DAY),
      );
    }
    return waitSeconds;
  }
}

function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

const rpcError = (message: string) => ({
  jsonrpc: "2.0",
  error: { code: -32000, message },
  id: null,
});

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

/** A key is passed on unchanged. Anything else in the header is refused, not guessed. */
function bearerKey(req: IncomingMessage): string | undefined | "invalid" {
  const header = req.headers.authorization;
  if (header === undefined) return undefined;
  const match = /^Bearer ([\x21-\x7e]{1,200})$/.exec(header);
  return match ? match[1] : "invalid";
}

export interface HttpApp {
  server: Server;
  /** Stops new work, waits for the calls in flight, resolves true when none was cut. */
  drain(capMs?: number): Promise<boolean>;
}

/**
 * The hosted server: stateless `POST /mcp`. Every request gets a new MCP
 * server and transport, so any restart loses nothing and no session is kept.
 */
export function createHttpApp(config: Config): HttpApp {
  const guests = new GuestCap(SHARED_GUEST_RANGES);
  const keyIsValid = createKeyCheck(
    config.apiUrl ?? "https://api.hertwill.com",
  );
  const inFlight = new Set<ServerResponse>();
  let draining = false;

  const server = createHttpServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (draining) res.setHeader("Connection", "close");

    if (path === "/health")
      return json(res, 200, { status: draining ? "draining" : "ok" });
    if (path === "/") {
      res.writeHead(302, { Location: "https://hertwill.com/mcp" });
      return void res.end();
    }
    if (path !== "/mcp") return json(res, 404, { error: "Not found" });
    if (req.method !== "POST")
      return json(res, 405, rpcError("Method not allowed. Use POST."), {
        Allow: "POST",
      });
    if (draining)
      return json(res, 503, rpcError("The server is restarting. Try again."), {
        "Retry-After": "5",
      });

    const started = Date.now();
    const correlationId = randomUUID();
    const ip = callerAddress(req);
    const key = bearerKey(req);
    let methods: string[] = [];
    let tool: string | undefined;
    let caller: "guest" | "key" | "invalid" = key ? "invalid" : "guest";
    // In flight until this handler ends, not until the socket closes: a caller
    // that leaves does not stop the work (the shutdown rule in hw-backoffice).
    inFlight.add(res);
    res.on("close", () => {
      logger.info(
        {
          event: "mcp_request",
          correlationId,
          ip,
          caller,
          methods,
          tool,
          status_code: res.statusCode,
          duration_ms: Date.now() - started,
        },
        "mcp_request",
      );
    });

    try {
      if (key === "invalid")
        return json(
          res,
          401,
          rpcError(
            "The Authorization header must be: Bearer <Hertwill API key>.",
          ),
        );

      let body: unknown;
      try {
        body = await readBody(req);
      } catch (err) {
        logger.debug({ err, correlationId }, "mcp_bad_body");
        return json(
          res,
          400,
          rpcError("The body must be JSON of at most 1 MB."),
        );
      }
      const messages = (Array.isArray(body) ? body : [body]) as Array<{
        method?: unknown;
        params?: { name?: unknown };
      }>;
      methods = messages.map((m) => String(m?.method ?? "response"));
      const call = messages.find((m) => m?.method === "tools/call");
      if (typeof call?.params?.name === "string") tool = call.params.name;

      // A key lifts the guest cap only when `/v1` says it is valid.
      let keyed = false;
      if (key) {
        const valid = await keyIsValid(key, ip, correlationId);
        if (valid === false)
          return json(
            res,
            401,
            rpcError(
              "This Hertwill API key is not valid. Make a key on the API keys page of your Hertwill account.",
            ),
          );
        keyed = valid === true;
        caller = keyed ? "key" : "guest";
      }

      if (!keyed) {
        const counted = methods.filter((m) => COUNTED_METHODS.has(m)).length;
        const waitSeconds = counted ? guests.check(ip, counted) : 0;
        if (waitSeconds) {
          logger.warn(
            { event: "guest_limited", correlationId, ip, waitSeconds },
            "guest_limited",
          );
          return json(
            res,
            429,
            rpcError(
              `Guest limit reached. Try again in ${waitSeconds} seconds. A Hertwill API key gives a store its own limit: https://hertwill.com/mcp`,
            ),
            { "Retry-After": String(waitSeconds) },
          );
        }
      }

      const mcp = createMcpServer({
        apiKey: key,
        hosted: {
          fetch: createHostedFetch({
            callerIp: ip,
            correlationId,
            deadline: started + TOOL_CALL_MS,
          }),
        },
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on("close", () => {
        // A rejected close must not end the process and cut the other calls.
        const failed = (err: unknown) =>
          logger.warn({ err, correlationId }, "mcp_close_failed");
        transport.close().catch(failed);
        mcp.close().catch(failed);
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      logger.error({ err, correlationId }, "mcp_request_failed");
      if (!res.headersSent) json(res, 500, rpcError("Internal server error."));
      // Headers are out: end the response, or it stays in flight until the caller leaves.
      else res.destroy();
    } finally {
      inFlight.delete(res);
    }
  });

  return {
    server,
    drain(capMs = DRAIN_CAP_MS) {
      draining = true;
      server.close();
      server.closeIdleConnections();
      const started = Date.now();
      return new Promise((resolve) => {
        const tick = setInterval(() => {
          const drainMs = Date.now() - started;
          if (inFlight.size > 0 && drainMs < capMs) return;
          clearInterval(tick);
          if (inFlight.size === 0) {
            logger.info(
              { event: "shutdown_drained", drain_ms: drainMs },
              "shutdown_drained",
            );
          } else {
            logger.error(
              {
                event: "shutdown_requests_cut",
                cut: inFlight.size,
                drain_ms: drainMs,
              },
              "shutdown_requests_cut",
            );
          }
          resolve(inFlight.size === 0);
        }, 50);
      });
    },
  };
}

/** Starts the hosted server and wires SIGTERM to the drain. */
export function startHttp(config: Config): void {
  const app = createHttpApp(config);
  app.server.listen(config.httpPort, "0.0.0.0", () => {
    logger.info(
      {
        port: config.httpPort,
        transport: "http",
        api: config.apiUrl ?? "public",
      },
      "hertwill-mcp hosted server listening",
    );
  });
  const stop = async () => {
    const clean = await app.drain();
    // Docker reads stderr through a pipe: let the last line leave before the exit.
    const done = () => process.exit(clean ? 0 : 1);
    setTimeout(done, 500).unref();
    process.stderr.write("", done);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

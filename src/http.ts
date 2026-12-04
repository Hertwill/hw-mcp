import { randomUUID } from "node:crypto";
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
    if (this.counts.size > 50_000) {
      for (const [k, c] of this.counts)
        if (c.resetAt <= now) this.counts.delete(k);
    }
    const shared = ip !== undefined && this.shared.check(ip, family(ip));
    const who = shared ? "shared" : (ip ?? "unknown");
    const limits = shared ? GUEST_LIMITS.shared : GUEST_LIMITS.perAddress;
    let waitSeconds = 0;
    for (let i = 0; i < calls; i++) {
      waitSeconds = Math.max(
        waitSeconds,
        this.take(`m:${who}`, limits.minute, MINUTE),
        this.take(`d:${who}`, limits.day, DAY),
      );
      const ceiling = this.take("d:all", GUEST_LIMITS.ceilingDay, DAY);
      if (
        ceiling &&
        this.counts.get("d:all")?.n === GUEST_LIMITS.ceilingDay + 1
      )
        logger.error(
          { event: "guest_ceiling_reached", limit: GUEST_LIMITS.ceilingDay },
          "guest_ceiling_reached",
        );
      waitSeconds = Math.max(waitSeconds, ceiling);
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
export function createHttpApp(config: Config, cap?: GuestCap): HttpApp {
  const guests = cap ?? new GuestCap(config.sharedGuestRanges);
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
    inFlight.add(res);
    res.on("close", () => {
      inFlight.delete(res);
      logger.info(
        {
          event: "mcp_request",
          correlationId,
          ip,
          caller: key ? "key" : "guest",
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
      } catch {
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

      if (!key) {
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
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      logger.error({ err, correlationId }, "mcp_request_failed");
      if (!res.headersSent) json(res, 500, rpcError("Internal server error."));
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

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { startHttp } from "./http.js";
import { logger } from "./logger.js";
import { createServer } from "./server.js";
import { initTelemetry } from "./telemetry.js";

const config = loadConfig();
initTelemetry();

if (config.transport === "http") {
  // ── Hosted server: stateless POST /mcp (src/http.ts) ──────────────────
  startHttp(config);
} else {
  // ── stdio transport (default, backward-compatible) ───────────────────
  logger.info("Starting hertwill-mcp server");

  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);

  logger.info("hertwill-mcp server connected via stdio");
}

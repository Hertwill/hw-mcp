import { z } from "zod";

const ConfigSchema = z
  .object({
    hertwillApiKey: z.string().optional(),
    logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
    transport: z.enum(["stdio", "http"]).default("stdio"),
    httpPort: z.coerce.number().int().min(1).max(65535).default(3000),
    /** Where `/v1` is. The hosted server sets the internal address (`http://backend-api:3000`). */
    apiUrl: z
      .string()
      .regex(
        /^https?:\/\/[^\s/]+/,
        "HERTWILL_API_URL must start with http:// or https://",
      )
      .optional(),
    production: z.boolean(),
  })
  .refine((c) => !(c.transport === "http" && c.production && !c.apiUrl), {
    message:
      "HERTWILL_API_URL is required for the HTTP transport in production (for example http://backend-api:3000). Through the public address every caller would count as one address.",
  });

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(): Config {
  return ConfigSchema.parse({
    hertwillApiKey: process.env.HERTWILL_API_KEY,
    logLevel: process.env.HERTWILL_MCP_LOG_LEVEL,
    transport: process.env.HERTWILL_MCP_TRANSPORT,
    httpPort: process.env.HERTWILL_MCP_PORT,
    apiUrl: process.env.HERTWILL_API_URL || undefined,
    production: process.env.NODE_ENV === "production",
  });
}

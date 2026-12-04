import { HertwillApiError } from "../errors/api-error.js";

/** One attempt may take this long. `/v1` over 7 days: 18 of 2.4 million calls took longer. */
const ATTEMPT_MS = 10_000;
/** A read repeats after these waits, so 3 attempts at most. A write goes once. */
const REPEAT_WAITS_MS = [250, 1_000];
const REPEAT_STATUS = new Set([502, 503, 504]);

export interface HostedFetchOptions {
  /** The caller's address as Caddy stated it. Sent as the only `X-Forwarded-For` value. */
  callerIp?: string;
  /** An id made by the MCP for this tool call. backend-api logs it. */
  correlationId: string;
  /** Epoch ms after which no attempt starts: the limit for the whole tool call. */
  deadline: number;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The `fetch` of the hosted server for calls to `/v1`.
 *
 * It names the caller, limits the time, and repeats only a GET. A write that
 * gets no answer is not sent again: the error says that the change may have
 * been saved, so the agent reads the state before it repeats.
 */
export function createHostedFetch(options: HostedFetchOptions): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    request.headers.set("X-Correlation-Id", options.correlationId);
    if (options.callerIp) {
      request.headers.set("X-Forwarded-For", options.callerIp);
    }
    const isRead = request.method === "GET";
    const attempts = isRead ? REPEAT_WAITS_MS.length + 1 : 1;

    for (let attempt = 0; ; attempt++) {
      const left = options.deadline - Date.now();
      const last = attempt >= attempts - 1 || left <= 0;
      try {
        if (left <= 0) throw new Error("deadline passed");
        const response = await fetch(request.clone(), {
          signal: AbortSignal.timeout(Math.min(ATTEMPT_MS, left)),
        });
        if (last || !REPEAT_STATUS.has(response.status)) return response;
      } catch {
        if (last) {
          // 408 on purpose: mapHertwillError adds "you can retry" to a 5xx,
          // and that is wrong for a write.
          throw new HertwillApiError(
            408,
            "API_NO_ANSWER",
            isRead
              ? "The Hertwill API did not answer. Try again in 30 seconds."
              : "The Hertwill API did not answer. The change may or may not be saved. Read the current state before you repeat it.",
            options.correlationId,
          );
        }
      }
      await wait(REPEAT_WAITS_MS[attempt]);
    }
  };
}

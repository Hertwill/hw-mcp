import { HertwillApiError } from "../errors/api-error.js";
import { logger } from "../logger.js";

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
    let answered: Response | undefined;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const left = options.deadline - Date.now();
      if (left <= 0) break;
      try {
        const response = await fetch(request.clone(), {
          signal: AbortSignal.any([
            request.signal,
            AbortSignal.timeout(Math.min(ATTEMPT_MS, left)),
          ]),
        });
        if (!REPEAT_STATUS.has(response.status)) return response;
        answered = response;
      } catch (err) {
        if (request.signal.aborted) throw err; // the caller left: not ours to explain
        answered = undefined;
        logger.warn(
          {
            event: "api_no_answer",
            correlationId: options.correlationId,
            method: request.method,
            attempt,
            err,
          },
          "api_no_answer",
        );
      }
      const pause = REPEAT_WAITS_MS[attempt];
      // The last attempt keeps its answer whole: no wait and no cancelled body.
      if (attempt === attempts - 1 || Date.now() + pause >= options.deadline)
        break;
      answered?.body?.cancel().catch(() => {});
      await wait(pause);
    }

    // The API answered with a 502, 503 or 504: give that answer back as it is.
    if (answered) return answered;
    // 408 on purpose: mapHertwillError adds "you can retry" to a 5xx, and that
    // is wrong for a write.
    throw new HertwillApiError(
      408,
      "API_NO_ANSWER",
      isRead
        ? "The Hertwill API did not answer. Try again in 30 seconds."
        : "The Hertwill API did not answer. The change may or may not be saved. Read the current state before you repeat it.",
      options.correlationId,
    );
  };
}

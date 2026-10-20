import Anthropic from "@anthropic-ai/sdk";
import type {
  Message,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources/messages";
import { type Logger, getEnv } from "@whatsappos/shared";
import { recordToCassette, replayFromCassette } from "./cassette";

export type AnthropicMessage = Message;

export interface CallAnthropicOptions {
  /** Max retries on retryable failures (429, 529, 5xx, network). Default 3. */
  maxRetries?: number;
  /** Base delay in ms for exponential backoff. Default 1000. Caps at 8000. */
  baseDelayMs?: number;
  /** Logger; if omitted, retries are silent. */
  log?: Logger;
  /** AbortSignal — propagated to the SDK. */
  signal?: AbortSignal;
  /** Optional client override — useful for tests and DI. */
  client?: Anthropic;
}

let cachedClient: Anthropic | undefined;

function getClient(): Anthropic {
  if (!cachedClient) {
    cachedClient = new Anthropic({ apiKey: getEnv().ANTHROPIC_API_KEY });
  }
  return cachedClient;
}

/** Reset the cached client; for tests only. */
export function resetAnthropicClient(): void {
  cachedClient = undefined;
}

function isRetryable(err: unknown): boolean {
  if (!(err instanceof Anthropic.APIError)) {
    // Network errors / fetch failures from the SDK come through as plain Error.
    return err instanceof Error && /fetch|network|ECONN|ETIMEDOUT/i.test(err.message);
  }
  if (err.status === undefined) return true;
  return err.status === 408 || err.status === 429 || err.status === 529 || err.status >= 500;
}

function backoffMs(attempt: number, base: number): number {
  return Math.min(base * 2 ** attempt, 8000);
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Calls anthropic.messages.create with retry on transient failures (429/529/5xx/
 * network). Permanent failures (401/400) throw immediately. Retries use
 * exponential backoff (1s, 2s, 4s) capped at 8s.
 *
 * Per CLAUDE.md operational rule 5, every Anthropic call MUST go through this
 * wrapper. It does NOT enforce H1/H2 cost caps — those are checked in the
 * agent loop before this is called.
 *
 * Eval harness hook: with ANTHROPIC_CASSETTE_MODE=replay the response comes
 * from the recorded cassette and the network is never touched; with =record
 * every live response is captured. Default (off) is a plain passthrough.
 */
export async function callAnthropicWithRetry(
  params: MessageCreateParamsNonStreaming,
  opts: CallAnthropicOptions = {},
): Promise<AnthropicMessage> {
  const replayed = replayFromCassette<Message>(params);
  if (replayed) return replayed;

  const maxRetries = opts.maxRetries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  const client = opts.client ?? getClient();
  let lastErr: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      // The SDK's overload returns a union (Stream | Message); the non-streaming
      // params guarantee Message, but TS can't see it through the overload.
      const message = (await client.messages.create(params, {
        signal: opts.signal,
      })) as Message;
      recordToCassette(params, message);
      return message;
    } catch (err) {
      lastErr = err;
      if (attempt === maxRetries || !isRetryable(err)) {
        throw err;
      }
      const delay = backoffMs(attempt, baseDelayMs);
      opts.log?.warn("anthropic call failed, retrying", {
        attempt,
        delay_ms: delay,
        err: err instanceof Error ? err.message : String(err),
      });
      await sleep(delay);
    }
  }
  // Unreachable, but TypeScript can't see the throw above.
  throw lastErr;
}

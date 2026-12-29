// A turn that died because the model API was unreachable is resumed later, with growing waits.
export const CONNECTION_RETRY_PROMPT =
  "The connection to the model API failed and interrupted your last turn. Continue where you left off. Check state before repeating any action that may already have run.";
export const MAX_CONNECTION_RETRIES = 8;
const BASE_MS = 5_000;
const CAP_MS = 5 * 60_000;

const CONNECTION_ERROR =
  /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)\b|API Error: (?:Connection (?:refused|error|reset|closed)|Unable to connect)/i;

export const isConnectionError = (text: string) => CONNECTION_ERROR.test(text);

/** Wait before the given attempt (1-based): 5 s, doubling, at most 5 minutes. */
export const connectionRetryDelay = (attempt: number) =>
  Math.min(CAP_MS, BASE_MS * 2 ** (attempt - 1));

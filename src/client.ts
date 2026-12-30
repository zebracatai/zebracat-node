// The hand-written layer over the generated operations: auth, retries, idempotency keys, typed errors and
// waitForVideo.

import { APIConnectionError, APITimeoutError, AuthenticationError, VideoFailedError, WaitTimeoutError, ZebracatError, makeAPIError } from "./errors.js";
import { GeneratedOperations, OPERATIONS } from "./generated/operations.js";
import type { components } from "./generated/schema.js";
import { headersOf, readBody } from "./http.js";
import type { OperationMeta, RequestArgs, RequestOptions } from "./types.js";
import { VERSION } from "./version.js";

export const DEFAULT_BASE_URL = "https://api.zebracat.ai";
const TOKEN_PATH = "/api/oauth/token";

/** Statuses worth another attempt. A 429 is always retried; a 5xx only when resending cannot do the work twice. */
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);
/** waitForVideo on an API that does not send `poll_after_s` yet: seconds per phase. */
const FALLBACK_POLL_S: Record<string, number> = { planning: 10, generating: 30, rendering: 15 };
/** Phases where nothing changes until the caller acts (or ever): waitForVideo returns. */
const STOP_PHASES = new Set(["completed", "plan_ready", "needs_input"]);
const FAILED_PHASES = new Set(["failed", "cancelled"]);

export type TaskView = components["schemas"]["TaskView"];
export type UploadLinkStored = components["schemas"]["UploadLinkStored"];

/** What `uploadWithLink` asks the link for. */
export interface UploadWithLinkParams {
  /** `picture` (default), `translate`, `clone`, `swap` or `voice_clone`: the accepted types and caps. */
  use?: "picture" | "translate" | "clone" | "swap" | "voice_clone";
  /** The file's name (its extension names the stored file). Defaults to the path's or File's name. */
  filename?: string;
  /** The file's type if you know it, e.g. `video/mp4`. */
  contentType?: string;
  /** Pictures: what it is for the plan (`person`, `place`, `product`, `style`, `other`, `logo`). */
  kind?: string;
  /** What to call it. */
  name?: string;
}

/** The tokens the OAuth token endpoint answered. */
export interface OAuthTokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
  [key: string]: unknown;
}

export interface ClientOptions {
  /** API key (`X-API-KEY`, billed from the API balance). Defaults to the ZEBRACAT_API_KEY environment variable. */
  apiKey?: string;
  /**
   * OAuth access token (`Authorization: Bearer zoa_…`, billed from the account's plan credits), or a function that
   * returns one. The function is called before each request, for an app that keeps and refreshes its own tokens.
   */
  accessToken?: string | (() => string | Promise<string>);
  /**
   * `"account"`: use the sign-in stored on this computer by `npx @zebracat/sdk login` or the Zebracat CLI, and refresh
   * it when it runs out. It is never used unless you ask for it here, and then it wins over ZEBRACAT_API_KEY.
   */
  auth?: "account";
  /** With `clientId`: on a 401 the client swaps it for a new pair once and repeats the call. */
  refreshToken?: string;
  clientId?: string;
  /** Only for confidential OAuth clients. */
  clientSecret?: string;
  /** Receives the new tokens after a refresh, so you can store them. */
  onTokenRefresh?: (tokens: OAuthTokens) => void | Promise<void>;
  /** Defaults to ZEBRACAT_BASE_URL, else https://api.zebracat.ai. */
  baseURL?: string;
  /** Milliseconds before one HTTP attempt times out (default 60 000). */
  timeoutMs?: number;
  /** Retries after the first attempt (default 3). */
  maxRetries?: number;
  /** A 429 or 5xx asking to wait longer than this (ms, default 60 000) is thrown instead of waited out. */
  maxRetryWaitMs?: number;
  defaultHeaders?: Record<string, string>;
  /** A fetch implementation (default: the global fetch, Node 18+). */
  fetch?: typeof fetch;
}

export interface WaitOptions {
  /** Give up after this many milliseconds (default 30 minutes). The video keeps going. */
  timeoutMs?: number;
  /** Override the API's `poll_after_s` (milliseconds). */
  pollIntervalMs?: number;
  /** Called with every answer. */
  onUpdate?: (video: TaskView) => void;
  signal?: AbortSignal;
}

function env(name: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.[name] || undefined;
}

/** `baseURL`, else ZEBRACAT_BASE_URL, else the live API; without a trailing slash. */
export function resolveBaseURL(baseURL?: string): string {
  let base = baseURL ?? env("ZEBRACAT_BASE_URL") ?? DEFAULT_BASE_URL;
  while (base.endsWith("/")) base = base.slice(0, -1);
  return base;
}

function newId(): string {
  return globalThis.crypto.randomUUID().split("-").join("");
}

/**
 * Client for the Zebracat public API.
 *
 * ```ts
 * const client = new Zebracat();                               // reads ZEBRACAT_API_KEY
 * const client = new Zebracat({ apiKey: "sk-…" });
 * const client = new Zebracat({ auth: "account" });            // the sign-in stored by `npx @zebracat/sdk login`
 * const client = new Zebracat({ accessToken: () => myToken() }); // your own OAuth
 * const client = new Zebracat({ accessToken: "zoa_…", refreshToken: "zor_…", clientId: "…", onTokenRefresh: save });
 * ```
 *
 * Every API operation is a method named after its operationId in camelCase (`createVideo`, `getVideo`, …).
 */
export class Zebracat extends GeneratedOperations {
  apiKey: string | undefined;
  /** The access token in use. Undefined with an API key, a token function or `auth: "account"`. */
  accessToken: string | undefined;
  refreshToken: string | undefined;
  readonly clientId: string | undefined;
  readonly clientSecret: string | undefined;
  readonly baseURL: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly maxRetryWaitMs: number;
  private readonly tokenFunction: (() => string | Promise<string>) | undefined;
  private readonly useStored: boolean;
  private readonly onTokenRefresh: ClientOptions["onTokenRefresh"];
  private readonly defaultHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private refreshing: Promise<void> | undefined;
  /** @internal Test seams: replaced by the test suite to skip real waiting. */
  _sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));
  /** @internal */
  _now: () => number = () => Date.now();

  constructor(options: ClientOptions = {}) {
    super();
    if (options.auth !== undefined && options.auth !== "account") throw new ZebracatError('auth can only be "account".');
    if (options.auth && (options.apiKey || options.accessToken || options.refreshToken)) {
      throw new ZebracatError('Pass either auth: "account" or a key or token, not both.');
    }
    let apiKey = options.apiKey;
    if (apiKey === undefined && options.accessToken === undefined && !options.auth) apiKey = env("ZEBRACAT_API_KEY");
    if (apiKey && options.accessToken) throw new ZebracatError("Pass either apiKey or accessToken, not both.");
    if (!apiKey && !options.accessToken && !options.auth) {
      throw new ZebracatError(
        'No credentials: pass { apiKey } (or set ZEBRACAT_API_KEY), pass { accessToken } from your own OAuth, or run `npx @zebracat/sdk login` and pass { auth: "account" }.',
      );
    }
    if (typeof options.accessToken === "function" && options.refreshToken) {
      throw new ZebracatError("refreshToken goes with an accessToken string; a function returns fresh tokens itself.");
    }
    if (options.refreshToken && !options.clientId) throw new ZebracatError("refreshToken needs the OAuth clientId it was issued to.");
    this.apiKey = apiKey;
    this.accessToken = typeof options.accessToken === "string" ? options.accessToken : undefined;
    this.tokenFunction = typeof options.accessToken === "function" ? options.accessToken : undefined;
    this.useStored = options.auth === "account";
    this.refreshToken = options.refreshToken;
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.onTokenRefresh = options.onTokenRefresh;
    this.baseURL = resolveBaseURL(options.baseURL);
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? 60_000;
    this.defaultHeaders = options.defaultHeaders ?? {};
    const f = options.fetch ?? globalThis.fetch;
    if (!f) throw new ZebracatError("No fetch available: use Node 18+ or pass { fetch }.");
    this.fetchImpl = f.bind(globalThis);
  }

  /** `refused` is the stored access token the API just answered 401 to. */
  private async authorize(refused?: string): Promise<{ headers: Record<string, string>; accessToken?: string }> {
    if (this.useStored) return (await import("./account.js")).storedAuth(this.baseURL, this.fetchImpl, refused);
    if (this.apiKey) return { headers: { "X-API-KEY": this.apiKey } };
    const accessToken = this.tokenFunction ? await this.tokenFunction() : this.accessToken;
    if (!accessToken) throw new ZebracatError("The accessToken function returned no token.");
    return { headers: { Authorization: `Bearer ${accessToken}` }, accessToken };
  }

  private static safeToResend(op: OperationMeta): boolean {
    return SAFE_METHODS.has(op.method) || op.replaysIdempotencyKey;
  }

  protected async request<T>(op: OperationMeta, args: RequestArgs): Promise<T> {
    const opts = args.options ?? {};
    let path = op.path;
    for (const [name, value] of Object.entries(args.path)) {
      const text = String(value);
      // "", "." and ".." would resolve to another endpoint once the URL is normalized: refuse them.
      if (text === "" || text === "." || text === "..") throw new ZebracatError(`Invalid ${name}: ${JSON.stringify(text)}`);
      path = path.split(`{${name}}`).join(encodeURIComponent(text));
    }
    const { query, body } = splitParams(op, args.params);
    const url = new URL(this.baseURL + path);
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, String(v));
    }
    const requestId = newId();
    const headers: Record<string, string> = {
      "User-Agent": `zebracat-node/${VERSION}`,
      Accept: "application/json",
      "X-Request-ID": requestId,
      ...this.defaultHeaders,
    };
    if (op.paid) headers["Idempotency-Key"] = opts.idempotencyKey ?? `zc-${newId()}`;
    Object.assign(headers, opts.headers ?? {});
    const maxRetries = opts.maxRetries ?? this.maxRetries;
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;

    let attempt = 0;
    let refreshed = false;
    let refused: string | undefined;
    for (;;) {
      const auth = op.auth ? await this.authorize(refused) : { headers: {} };
      const encoded = await encodeBody(op, body);
      let response: Response;
      try {
        response = await this.send(url, {
          method: op.method,
          headers: { ...headers, ...encoded.headers, ...auth.headers },
          body: encoded.body,
          redirect: "manual",
        }, timeoutMs, opts.signal);
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        const timedOut = err instanceof APITimeoutError;
        const neverSent = !timedOut && isConnectRefused(err);
        if (attempt < maxRetries && (neverSent || Zebracat.safeToResend(op))) {
          attempt += 1;
          await this._sleep(backoffMs(attempt));
          continue;
        }
        if (timedOut) throw new APITimeoutError((err as Error).message, requestId);
        throw new APIConnectionError(`${op.method} ${op.path} failed: ${(err as Error)?.message ?? err}`, requestId, err);
      }

      if (response.status === 401 && auth.accessToken && (this.refreshToken || this.useStored) && !refreshed) {
        refreshed = true;
        await response.body?.cancel();
        if (this.useStored) refused = auth.accessToken;
        else await this.refresh(auth.accessToken);
        continue;
      }
      if (RETRY_STATUSES.has(response.status) && attempt < maxRetries && (response.status === 429 || Zebracat.safeToResend(op))) {
        const wait = this.retryWaitMs(response, attempt + 1);
        if (wait !== undefined) {
          await response.body?.cancel();
          attempt += 1;
          await this._sleep(wait);
          continue;
        }
      }
      return (await parse(response, requestId)) as T;
    }
  }

  private async send(url: URL, init: RequestInit, timeoutMs: number, signal: AbortSignal | undefined): Promise<Response> {
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (timedOut) throw new APITimeoutError(`${init.method} ${url.pathname} timed out after ${timeoutMs} ms`);
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private retryWaitMs(response: Response, attempt: number): number | undefined {
    const after = retryAfterSeconds(response.headers.get("Retry-After"));
    if (after === undefined) return backoffMs(attempt);
    const ms = after * 1000;
    return ms <= this.maxRetryWaitMs ? ms : undefined;
  }

  /** Swap the refresh token for a new pair (the API rotates both). Concurrent 401s share one refresh. */
  private async refresh(sentToken: string | undefined): Promise<void> {
    if (this.accessToken !== sentToken) return;
    if (!this.refreshing) {
      this.refreshing = this.doRefresh().finally(() => {
        this.refreshing = undefined;
      });
    }
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: this.refreshToken ?? "", client_id: this.clientId ?? "" });
    if (this.clientSecret) form.set("client_secret", this.clientSecret);
    let response: Response;
    try {
      response = await this.send(new URL(this.baseURL + TOKEN_PATH), {
        method: "POST",
        headers: { "User-Agent": `zebracat-node/${VERSION}`, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      }, this.timeoutMs, undefined);
    } catch (err) {
      throw new APIConnectionError(`OAuth token refresh failed: ${(err as Error)?.message ?? err}`, undefined, err);
    }
    const body = await readBody(response);
    const tokens = body as OAuthTokens | undefined;
    if (response.status !== 200 || !tokens || typeof tokens !== "object" || !tokens.access_token) {
      throw new AuthenticationError("The access token expired and the refresh token was refused: sign in again.", {
        status: response.status,
        body,
        headers: headersOf(response),
        requestId: response.headers.get("X-Request-ID") ?? undefined,
      });
    }
    this.accessToken = tokens.access_token;
    this.refreshToken = tokens.refresh_token ?? this.refreshToken;
    await this.onTokenRefresh?.(tokens);
  }

  /**
   * Upload one file through a one-time upload link and resolve to where it is stored.
   *
   * `file` is a local path (Node), a `Blob`/`File`, a `Uint8Array` or an `ArrayBuffer`. `use` picks the accepted
   * types and caps (`picture`, `translate`, `clone`, `swap`, `voice_clone`); send the answer's `url` to the call
   * `use` names (a `translate` video goes in `translateVideo({ video_url })`). Two calls: `createUploadLink`, then
   * the file goes to the link's `upload_url` without credentials (`uploadToLink`).
   */
  async uploadWithLink(file: string | Blob | Uint8Array | ArrayBuffer, params: UploadWithLinkParams = {}, options?: RequestOptions): Promise<UploadLinkStored> {
    let data: Blob | Uint8Array | ArrayBuffer;
    let filename = params.filename;
    if (typeof file === "string") {
      const [{ readFile }, { basename }] = await Promise.all([import("node:fs/promises"), import("node:path")]);
      data = new Uint8Array(await readFile(file));
      filename ??= basename(file);
    } else {
      data = file;
      const name = (file as Blob & { name?: string }).name;
      if (!filename && typeof name === "string" && name) filename = name;
    }
    const fields: Record<string, string | undefined> = {
      use: params.use ?? "picture",
      filename,
      content_type: params.contentType,
      kind: params.kind,
      name: params.name,
    };
    const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    const link = await this.createUploadLink(body as Parameters<GeneratedOperations["createUploadLink"]>[0], options);
    const marker = "/uploads/link/";
    const linkPath = new URL(link.upload_url).pathname;
    const at = linkPath.indexOf(marker);
    if (at < 0) throw new ZebracatError(`Unexpected upload_url: ${link.upload_url}`);
    const token = decodeURIComponent(linkPath.slice(at + marker.length));
    return this.uploadToLink(token, data, options);
  }

  /**
   * Read `getVideo` until the video stops changing on its own, waiting `poll_after_s` between reads.
   *
   * Resolves when the phase is `completed` (`video_url` is the file), `plan_ready` (a plan made with
   * `auto_generate: false`: show the quote, call `generateVideo`, then wait again) or `needs_input` (answer
   * `question` with `answerVideoQuestion`). Rejects with VideoFailedError when it ends `failed` or `cancelled`, and
   * WaitTimeoutError after `timeoutMs` (the video keeps going; wait again later).
   */
  async waitForVideo(taskId: string, options: WaitOptions = {}): Promise<TaskView> {
    const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
    const deadline = this._now() + timeoutMs;
    for (;;) {
      const answer = await this.request<TaskView>(OPERATIONS.get_video, { path: { task_id: taskId }, params: undefined, options: { signal: options.signal } });
      options.onUpdate?.(answer);
      const video = answer as unknown as Record<string, unknown>;
      const phase = String(video.phase ?? "");
      if (FAILED_PHASES.has(phase)) {
        let reason = video.error as unknown;
        if (reason && typeof reason === "object") {
          const e = reason as Record<string, unknown>;
          reason = e.message ?? e.code;
        }
        throw new VideoFailedError(`Video ${taskId} ${phase}${reason ? `: ${reason}` : ""}`, video);
      }
      let waitS: number;
      if ("poll_after_s" in video) {
        if (video.poll_after_s === null || video.poll_after_s === undefined) return answer;
        waitS = Number(video.poll_after_s);
      } else if (STOP_PHASES.has(phase)) {
        return answer;
      } else {
        waitS = FALLBACK_POLL_S[phase] ?? 15;
      }
      let waitMs = options.pollIntervalMs ?? waitS * 1000;
      const remaining = deadline - this._now();
      if (remaining <= 0) throw new WaitTimeoutError(`Video ${taskId} is still ${phase} after ${timeoutMs} ms.`, video);
      waitMs = Math.max(1000, Math.min(waitMs, remaining));
      await this._sleep(waitMs);
    }
  }
}

// ------------------------------------------------------------------ helpers

function splitParams(op: OperationMeta, params: unknown): { query: Record<string, unknown>; body: Record<string, unknown> | undefined } {
  if (params === undefined || params === null) return { query: {}, body: undefined };
  const all = params as Record<string, unknown>;
  if (op.body === "binary") return { query: {}, body: params as Record<string, unknown> };
  if (op.wrapped) return { query: (all.query as Record<string, unknown>) ?? {}, body: all.body as Record<string, unknown> };
  const query: Record<string, unknown> = {};
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(all)) {
    if (v === undefined) continue;
    if (op.query.includes(k)) query[k] = v;
    else body[k] = v;
  }
  return { query, body: op.body ? body : undefined };
}

async function encodeBody(op: OperationMeta, body: Record<string, unknown> | undefined): Promise<{ body?: BodyInit; headers: Record<string, string> }> {
  if (!op.body || body === undefined) return { headers: {} };
  if (op.body === "json") return { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } };
  if (op.body === "binary") {
    const file = body as unknown as Blob | Uint8Array | ArrayBuffer;
    const type = file instanceof Blob && file.type ? file.type : "application/octet-stream";
    return { body: file instanceof Blob ? file : new Blob([file as BlobPart]), headers: { "Content-Type": type } };
  }
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null) continue;
    if (value instanceof Blob) {
      const name = (value as Blob & { name?: string }).name || "upload";
      form.append(key, value, name);
    } else if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
      form.append(key, new Blob([value as BlobPart]), "upload");
    } else if (typeof value === "object") {
      form.append(key, JSON.stringify(value));
    } else {
      form.append(key, String(value));
    }
  }
  return { body: form, headers: {} };
}

async function parse(response: Response, requestId: string): Promise<unknown> {
  const status = response.status;
  if (status >= 400) {
    const body = await readBody(response);
    const fromBody = body && typeof body === "object" ? ((body as Record<string, unknown>).request_id as string | undefined) : undefined;
    const rid = fromBody || response.headers.get("X-Request-ID") || requestId;
    throw makeAPIError(status, body, headersOf(response), rid, retryAfterSeconds(response.headers.get("Retry-After")));
  }
  if (status >= 300 && status < 400) {
    await response.body?.cancel();
    return response.headers.get("Location") ?? undefined;
  }
  return readBody(response);
}

/** `Retry-After` as seconds: a number, or an HTTP date. */
export function retryAfterSeconds(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const n = Number(trimmed);
  if (trimmed !== "" && Number.isFinite(n)) return Math.max(0, n);
  const when = Date.parse(trimmed);
  if (Number.isNaN(when)) return undefined;
  return Math.max(0, (when - Date.now()) / 1000);
}

/** 500 ms, 1 s, 2 s, … capped at 8 s, minus up to 25 % jitter. */
function backoffMs(attempt: number): number {
  const base = Math.min(8000, 500 * 2 ** (attempt - 1));
  return base * (1 - 0.25 * Math.random());
}

function isConnectRefused(err: unknown): boolean {
  const cause = (err as { cause?: { code?: string } })?.cause;
  return cause?.code === "ECONNREFUSED" || cause?.code === "ENOTFOUND" || cause?.code === "EAI_AGAIN";
}

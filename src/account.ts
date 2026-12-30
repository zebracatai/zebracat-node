// The person's own sign-in, stored in ~/.zebracat and shared with the Zebracat CLI. Node only: the client loads this
// file on the first call made with `auth: "account"`.

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { APIConnectionError, AuthenticationError, ZebracatError, makeAPIError } from "./errors.js";
import { headersOf, readBody } from "./http.js";
import { VERSION } from "./version.js";

/** A token this close to its end is refreshed before it is used. */
const REFRESH_EARLY_MS = 2 * 60 * 1000;
/** A lock older than this was left by a process that died. The CLI uses the same number. */
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 60_000;
/** Shorter than LOCK_STALE_MS: a slow refresh must end before another process may take the lock over. */
const TOKEN_TIMEOUT_MS = 20_000;

/** credentials.json. The CLI reads and writes the same file: `api_key`, or the account's tokens. */
export interface StoredCredentials {
  api_key?: string;
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_at?: string;
  client_id?: string;
  scope?: string;
  token_endpoint?: string;
  revocation_endpoint?: string;
  /** The API the tokens were made for. They are never sent to another one. */
  base_url?: string;
}

export interface TokenAnswer {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

function pathOf(name: string): string {
  return join(homedir(), ".zebracat", name);
}

export async function readCredentials(): Promise<StoredCredentials> {
  const path = pathOf("credentials.json");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  try {
    return JSON.parse(text) as StoredCredentials;
  } catch {
    throw new ZebracatError(`${path} is not valid JSON. Sign in again: npx @zebracat/sdk login`);
  }
}

async function writeCredentials(creds: StoredCredentials): Promise<void> {
  const temporary = pathOf(`.credentials.json.${randomBytes(6).toString("hex")}`);
  try {
    await writeFile(temporary, JSON.stringify(creds, null, 2), { mode: 0o600, flag: "wx" });
    await rename(temporary, pathOf("credentials.json"));
  } catch (err) {
    await rm(temporary, { force: true });
    throw err;
  }
}

/** Run `work` while holding ~/.zebracat/credentials.lock, the lock the CLI takes too. */
async function withLock<T>(work: () => Promise<T>): Promise<T> {
  const path = pathOf("credentials.lock");
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await (await open(path, "wx", 0o600)).close();
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const held = await stat(path).catch(() => undefined);
    if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) {
      await rm(path, { force: true });
      continue;
    }
    if (Date.now() > deadline) throw new ZebracatError(`Another program kept ${path} locked for a minute. Try again.`);
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    return await work();
  } finally {
    await rm(path, { force: true });
  }
}

/** Store `next` (or, without it, remove the file) and resolve to what was there before. */
export async function replaceCredentials(next: StoredCredentials | undefined): Promise<StoredCredentials> {
  return withLock(async () => {
    const before = await readCredentials().catch(() => ({}));
    if (next) await writeCredentials(next);
    else await rm(pathOf("credentials.json"), { force: true });
    return before;
  });
}

export function withTokens(creds: StoredCredentials, tokens: TokenAnswer): StoredCredentials {
  return {
    ...creds,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token ?? creds.refresh_token,
    token_type: tokens.token_type ?? creds.token_type,
    expires_at: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : undefined,
    scope: tokens.scope ?? creds.scope,
  };
}

/** POST a form to the token endpoint. A refused grant is an AuthenticationError whose message starts with `refused`. */
export async function requestToken(fetchImpl: typeof fetch, endpoint: string, form: Record<string, string>, refused: string): Promise<TokenAnswer> {
  let response: Response;
  let body: unknown;
  try {
    response = await postForm(fetchImpl, endpoint, form);
    body = await readBody(response);
  } catch (err) {
    throw new APIConnectionError(`Could not reach the sign-in server: ${(err as Error)?.message ?? err}`, undefined, err);
  }
  const answer = (body && typeof body === "object" ? body : {}) as TokenAnswer & { error?: string; error_description?: string };
  if (response.status !== 200) {
    const headers = headersOf(response);
    if (answer.error === "invalid_grant" || answer.error === "invalid_client") {
      const reason = answer.error_description ?? answer.error;
      throw new AuthenticationError(`${refused} (${reason}). Run: npx @zebracat/sdk login`, { status: response.status, body, headers });
    }
    throw makeAPIError(response.status, body, headers, headers["x-request-id"], undefined);
  }
  if (!answer.access_token) throw new ZebracatError("The sign-in server answered without an access token.");
  return answer;
}

export function postForm(fetchImpl: typeof fetch, endpoint: string, form: Record<string, string>): Promise<Response> {
  return fetchImpl(endpoint, {
    method: "POST",
    headers: { "User-Agent": `zebracat-node/${VERSION}`, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });
}

export function hasAccount(creds: StoredCredentials): boolean {
  return Boolean(creds.access_token && creds.refresh_token && creds.base_url && creds.token_endpoint && creds.client_id);
}

function sameBase(a: string, b: string): boolean {
  const plain = (url: string) => (url.endsWith("/") ? url.slice(0, -1) : url).toLowerCase();
  return plain(a) === plain(b);
}

async function readFor(baseURL: string): Promise<StoredCredentials> {
  const creds = await readCredentials();
  if (creds.api_key) return creds;
  if (!hasAccount(creds)) {
    throw new ZebracatError("Nobody is signed in on this computer. Run: npx @zebracat/sdk login (or pass { apiKey }, or set ZEBRACAT_API_KEY).");
  }
  if (!sameBase(creds.base_url!, baseURL)) {
    throw new ZebracatError(`The stored sign-in is for ${creds.base_url}, and this client calls ${baseURL}. Pass { baseURL: "${creds.base_url}" }, or sign in to ${baseURL} with ZEBRACAT_BASE_URL set to it.`);
  }
  return creds;
}

function endsSoon(creds: StoredCredentials): boolean {
  const end = Date.parse(creds.expires_at ?? "");
  // The CLI writes the year 1 when the server gave no lifetime.
  return end > 0 && end - Date.now() < REFRESH_EARLY_MS;
}

const refreshes = new Map<string, Promise<StoredCredentials>>();

/**
 * Replace the access token `stale`. The server ends the sign-in when a refresh token is used twice, so the file is
 * read again under the lock, and a token another process stored meanwhile is used instead of refreshing.
 */
function refresh(baseURL: string, fetchImpl: typeof fetch, stale: string): Promise<StoredCredentials> {
  let running = refreshes.get(stale);
  if (!running) {
    running = withLock(async () => {
      const creds = await readFor(baseURL);
      if (creds.api_key || creds.access_token !== stale) return creds;
      const form = { grant_type: "refresh_token", refresh_token: creds.refresh_token!, client_id: creds.client_id! };
      const next = withTokens(creds, await requestToken(fetchImpl, creds.token_endpoint!, form, "Your Zebracat sign-in ended"));
      await writeCredentials(next);
      return next;
    }).finally(() => refreshes.delete(stale));
    refreshes.set(stale, running);
  }
  return running;
}

/** The stored sign-in as a header for `baseURL`. `refused` is the access token the API just answered 401 to. */
export async function storedAuth(baseURL: string, fetchImpl: typeof fetch, refused?: string): Promise<{ headers: Record<string, string>; accessToken?: string }> {
  let creds = await readFor(baseURL);
  if (!creds.api_key && (creds.access_token === refused || endsSoon(creds))) {
    creds = await refresh(baseURL, fetchImpl, creds.access_token!);
  }
  if (creds.api_key) return { headers: { "X-API-KEY": creds.api_key } };
  return { headers: { Authorization: `Bearer ${creds.access_token}` }, accessToken: creds.access_token };
}

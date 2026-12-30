// Signing a person in: OAuth 2.1 with PKCE in the browser, or an API key. Node only; index.ts loads it on first use.

import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hasAccount, postForm, readCredentials, replaceCredentials, requestToken, withTokens } from "./account.js";
import type { StoredCredentials } from "./account.js";
import { Zebracat, resolveBaseURL } from "./client.js";
import { APIConnectionError, AuthenticationError, ZebracatError } from "./errors.js";
import { readBody } from "./http.js";
import { ask, canAsk, choose } from "./prompt.js";
import type { Account, LoginOptions, SignIn } from "./types.js";
import { VERSION } from "./version.js";

const SCOPE = "video:read video:write publish:write account:read";
/** The server's copy-and-paste redirect: after "Allow" its page shows the code. */
const PASTE_REDIRECT = "urn:ietf:wg:oauth:2.0:oob";
const BROWSER_WAIT_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 30_000;

interface Server {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint?: string;
}

export async function login(options: LoginOptions = {}): Promise<SignIn> {
  let method = options.method ?? (options.apiKey ? "api_key" : undefined);
  if (!method) {
    if (!canAsk()) {
      throw new ZebracatError(
        'There is no terminal to ask how to sign in. In a script or CI, set ZEBRACAT_API_KEY. In an app, call login({ method: "account" }) or login({ apiKey }).',
      );
    }
    const picked = await choose("How do you want to sign in?", [
      { label: "Sign in with your Zebracat account (opens your browser)", note: "Videos spend your plan's credit." },
      { label: "Enter an API key", note: "Videos spend your API dollar balance." },
    ]);
    method = picked === 0 ? "account" : "api_key";
  }
  return method === "account" ? accountLogin(options) : keyLogin(options);
}

async function keyLogin(options: LoginOptions): Promise<SignIn> {
  if (!options.apiKey && !canAsk()) throw new ZebracatError("There is no terminal to ask for the API key. Pass login({ apiKey }), or set ZEBRACAT_API_KEY.");
  const apiKey = options.apiKey ?? (await ask("Paste your API key (it stays hidden): ", { hidden: true }));
  if (!apiKey) throw new ZebracatError("No API key was entered. Nothing was saved.");
  const client = new Zebracat({ apiKey, baseURL: options.baseURL, fetch: options.fetch });
  let account: Account;
  try {
    account = await client.getAccount();
  } catch (err) {
    if (err instanceof AuthenticationError) throw new ZebracatError(`That API key was not accepted (${err.message}). Nothing was saved.`);
    throw err;
  }
  const before = await replaceCredentials({ api_key: apiKey });
  await revoke(options.fetch ?? fetch, before);
  return { method: "api_key", baseURL: client.baseURL, account };
}

async function accountLogin(options: LoginOptions): Promise<SignIn> {
  const fetchImpl = options.fetch ?? fetch;
  const baseURL = resolveBaseURL(options.baseURL);
  const paste = !(options.browser ?? canOpenBrowser());
  if (paste && !canAsk()) {
    throw new ZebracatError("This machine has no browser to open and no terminal to paste a code into. Sign in with an API key, or set ZEBRACAT_API_KEY.");
  }
  const server = await discover(fetchImpl, baseURL);
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const callback = await listenForCode(state);
  let code: string;
  let clientId: string;
  const redirect = paste ? PASTE_REDIRECT : callback.redirectURI;
  try {
    // Registered with the local address either way: the server accepts its paste page for every client.
    clientId = await register(fetchImpl, server, callback.redirectURI);
    const link = new URL(server.authorization_endpoint);
    const query = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      scope: SCOPE,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    };
    for (const [name, value] of Object.entries(query)) link.searchParams.set(name, value);
    if (paste) {
      process.stderr.write(`Open this link on any device, sign in to Zebracat and press Allow:\n\n  ${link}\n\n`);
      code = pastedCode(await ask("Then paste the code it shows here: "), state);
    } else {
      process.stderr.write(`Opening your browser to sign in to Zebracat. If it does not open, go to:\n\n  ${link}\n\nWaiting for you to press Allow (Ctrl-C stops)...\n`);
      openBrowser(link.href);
      code = await callback.wait(options.timeoutMs ?? BROWSER_WAIT_MS);
    }
  } finally {
    callback.close();
  }

  const form = { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier, client_id: clientId };
  const tokens = await requestToken(fetchImpl, server.token_endpoint, form, "The code was not accepted and nothing was saved");
  const creds = withTokens({ client_id: clientId, token_endpoint: server.token_endpoint, revocation_endpoint: server.revocation_endpoint, base_url: baseURL }, tokens);
  if (!hasAccount(creds)) throw new ZebracatError("The sign-in server answered without a refresh token. Nothing was saved.");
  await revoke(fetchImpl, await replaceCredentials(creds));
  const account = await new Zebracat({ auth: "account", baseURL, fetch: fetchImpl }).getAccount();
  return { method: "account", baseURL, account };
}

export async function whoami(options: Pick<LoginOptions, "baseURL" | "fetch"> = {}): Promise<SignIn> {
  const client = new Zebracat({ auth: "account", ...options });
  const account = await client.getAccount();
  return { method: (await readCredentials()).api_key ? "api_key" : "account", baseURL: client.baseURL, account };
}

export async function logout(options: Pick<LoginOptions, "fetch"> = {}): Promise<{ revoked: boolean }> {
  return { revoked: await revoke(options.fetch ?? fetch, await replaceCredentials(undefined)) };
}

/** End a sign-in on the server too. The local file no longer holds it, so a server that is down is not an error. */
async function revoke(fetchImpl: typeof fetch, creds: StoredCredentials): Promise<boolean> {
  if (!creds.revocation_endpoint || !hasAccount(creds)) return false;
  try {
    for (const token of [creds.refresh_token!, creds.access_token!]) {
      const response = await postForm(fetchImpl, creds.revocation_endpoint, { token });
      await response.body?.cancel();
      if (response.status !== 200) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function discover(fetchImpl: typeof fetch, baseURL: string): Promise<Server> {
  let problem = "";
  // Behind some proxies only the /api/oauth copy is served.
  for (const path of ["/.well-known/oauth-authorization-server", "/api/oauth/.well-known/oauth-authorization-server"]) {
    let response: Response;
    let body: unknown;
    try {
      response = await fetchImpl(baseURL + path, { headers: { Accept: "application/json", "User-Agent": `zebracat-node/${VERSION}` }, redirect: "manual", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      body = await readBody(response);
    } catch (err) {
      throw new APIConnectionError(`Could not reach ${baseURL}: ${(err as Error)?.message ?? err}`, undefined, err);
    }
    const server = (body && typeof body === "object" ? body : {}) as Server;
    if (response.status !== 200 || !server.authorization_endpoint || !server.token_endpoint || !server.registration_endpoint) {
      problem = `${path} answered ${response.status}`;
      continue;
    }
    const { authorization_endpoint, token_endpoint, registration_endpoint, revocation_endpoint } = server;
    for (const endpoint of [authorization_endpoint, token_endpoint, registration_endpoint, revocation_endpoint]) {
      if (endpoint && !onSameHost(endpoint, baseURL)) throw new ZebracatError(`The sign-in server named an address that is not on ${baseURL} (${endpoint}). Not signing in.`);
    }
    return server;
  }
  throw new ZebracatError(`${baseURL} has no account sign-in (${problem}). Sign in with an API key instead.`);
}

function onSameHost(endpoint: string, baseURL: string): boolean {
  const url = new URL(endpoint);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return url.host === new URL(baseURL).host && (url.protocol === "https:" || (url.protocol === "http:" && local));
}

async function register(fetchImpl: typeof fetch, server: Server, redirectURI: string): Promise<string> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetchImpl(server.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": `zebracat-node/${VERSION}` },
      body: JSON.stringify({
        client_name: "Zebracat SDK for Node.js",
        redirect_uris: [redirectURI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: SCOPE,
        client_uri: "https://github.com/zebracatai/zebracat-node",
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    body = await readBody(response);
  } catch (err) {
    throw new APIConnectionError(`Could not reach the sign-in server: ${(err as Error)?.message ?? err}`, undefined, err);
  }
  if (response.status === 429) throw new ZebracatError("Too many sign-ins from this network in the last hour. Try again in an hour, or sign in with an API key.");
  const clientId = (body as { client_id?: string } | undefined)?.client_id;
  if (!response.ok || !clientId) throw new ZebracatError(`The sign-in server refused to start a sign-in (${response.status}). Try again, or sign in with an API key.`);
  return clientId;
}

/** A server on 127.0.0.1 that takes the browser's redirect. A redirect with another `state` is refused and ignored. */
async function listenForCode(state: string): Promise<{ redirectURI: string; wait(timeoutMs: number): Promise<string>; close(): void }> {
  let settle: (result: string | Error) => void;
  const result = new Promise<string | Error>((resolve) => {
    settle = resolve;
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") return page(res, 404, "Not found", "This is not a sign-in page.");
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    if (!sameText(url.searchParams.get("state") ?? "", state)) {
      return page(res, 400, "This sign-in link is out of date", "Go back to your terminal and sign in again.");
    }
    if (error) {
      page(res, 200, "Not signed in", "Nothing was saved. You can close this tab.");
      const reason = error === "access_denied" ? "You chose Deny on the Zebracat page." : `The sign-in was refused (${url.searchParams.get("error_description") ?? error}).`;
      return settle(new ZebracatError(`${reason} Nothing was saved.`));
    }
    if (!code) return page(res, 400, "No code", "The page came back without a code. Sign in again.");
    page(res, 200, "Almost done", "Go back to your terminal to finish. You can close this tab.");
    settle(code);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    redirectURI: `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`,
    async wait(timeoutMs) {
      const timer = setTimeout(() => settle(new ZebracatError("The browser did not answer in time. Nothing was saved. Sign in again.")), timeoutMs);
      const answer = await result;
      clearTimeout(timer);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    close() {
      server.close();
      server.closeIdleConnections();
    },
  };
}

function sameText(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
}

function page(res: ServerResponse, status: number, title: string, text: string): void {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Zebracat</title>
<style>body{font-family:system-ui,sans-serif;background:#f6f5fb;color:#1d1b26;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
main{background:#fff;border-radius:16px;padding:32px 36px;max-width:420px}h1{font-size:22px;margin:0 0 8px;color:#6b3bf4}p{margin:0;line-height:1.5}</style>
</head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`);
}

/** The pasted code, or the code inside a pasted address. */
function pastedCode(text: string, state: string): string {
  const address = URL.canParse(text) ? new URL(text).searchParams : undefined;
  const code = address ? address.get("code") : text;
  if (!code) throw new ZebracatError("No code was pasted. Nothing was saved.");
  const pastedState = address?.get("state");
  if (pastedState && !sameText(pastedState, state)) throw new ZebracatError("That address belongs to another sign-in. Nothing was saved. Sign in again.");
  return code;
}

function canOpenBrowser(): boolean {
  const { env, platform } = process;
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  return platform === "darwin" || platform === "win32" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

function openBrowser(link: string): void {
  const [command, ...args] =
    process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler"] : ["xdg-open"];
  const child = spawn(command!, [...args, link], { stdio: "ignore", detached: true });
  child.once("error", () => process.stderr.write("Could not open a browser: open the link above yourself.\n"));
  child.unref();
}

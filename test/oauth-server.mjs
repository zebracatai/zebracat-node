// A sign-in server with the API's rules: PKCE S256, exact redirect addresses, one-use codes, a refresh token that
// changes on every use, and a sign-in that ends when a refresh token is used twice. /authorize presses Allow at once.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";

const PASTE = "urn:ietf:wg:oauth:2.0:oob";

export async function startOAuth() {
  const clients = new Map();
  const codes = new Map();
  const live = new Map(); // token -> client
  const used = new Set();
  const state = { url: "", deny: false, expiresIn: 86400, tokenDelayMs: 0, registerStatus: 201, refreshes: 0, reuses: 0, revoked: [], seen: [], live, metadata: {} };

  const pair = (client) => {
    const tokens = { access_token: `zoa_${randomUUID()}`, refresh_token: `zor_${randomUUID()}` };
    live.set(tokens.access_token, client).set(tokens.refresh_token, client);
    return { ...tokens, token_type: "Bearer", expires_in: state.expiresIn, scope: "account:read" };
  };

  const token = (form) => {
    const client = form.get("client_id");
    const refuse = (error_description) => [400, { error: "invalid_grant", error_description }];
    if (!clients.has(client)) return [401, { error: "invalid_client" }];
    if (form.get("grant_type") === "authorization_code") {
      const code = codes.get(form.get("code"));
      codes.delete(form.get("code"));
      if (!code || code.client !== client) return refuse("authorization code invalid, expired or already used");
      if (code.redirect !== form.get("redirect_uri")) return refuse("redirect_uri mismatch");
      if (createHash("sha256").update(form.get("code_verifier")).digest("base64url") !== code.challenge) return refuse("PKCE verification failed");
      return [200, pair(client)];
    }
    const refresh = form.get("refresh_token");
    state.refreshes++;
    if (used.has(refresh)) {
      state.reuses++;
      for (const [t, c] of live) if (c === client) live.delete(t);
      return refuse("refresh token already used; all tokens for this app were revoked");
    }
    if (live.get(refresh) !== client) return refuse("refresh token expired or revoked");
    used.add(refresh);
    for (const [t, c] of live) if (c === client) live.delete(t);
    return [200, pair(client)];
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, state.url);
    let body = "";
    for await (const chunk of req) body += chunk;
    state.seen.push({ path: url.pathname, query: url.search, headers: req.headers });
    const send = (status, payload, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
    };
    const at = (name) => `${state.url}/api/oauth/${name}`;
    switch (url.pathname) {
      case "/api/oauth/.well-known/oauth-authorization-server":
        return send(200, { authorization_endpoint: at("authorize"), token_endpoint: at("token"), registration_endpoint: at("register"), revocation_endpoint: at("revoke"), ...state.metadata });
      case "/api/oauth/register": {
        const id = `cid_${randomUUID()}`;
        clients.set(id, JSON.parse(body).redirect_uris[0]);
        return send(state.registerStatus, { client_id: id });
      }
      case "/api/oauth/authorize": {
        const q = url.searchParams;
        const redirect = q.get("redirect_uri");
        if (![PASTE, clients.get(q.get("client_id"))].includes(redirect) || q.get("code_challenge_method") !== "S256") return send(400, {});
        if (state.deny) return send(302, "", { Location: `${redirect}?error=access_denied&state=${q.get("state")}` });
        const code = randomUUID();
        codes.set(code, { client: q.get("client_id"), redirect, challenge: q.get("code_challenge") });
        return redirect === PASTE ? send(200, code) : send(302, "", { Location: `${redirect}?code=${code}&state=${q.get("state")}` });
      }
      case "/api/oauth/token":
        await new Promise((r) => setTimeout(r, state.tokenDelayMs));
        return send(...token(new URLSearchParams(body)));
      case "/api/oauth/revoke":
        state.revoked.push(new URLSearchParams(body).get("token"));
        live.delete(state.revoked.at(-1));
        return send(200, "");
      case "/api/v1/public/account": {
        const allowed = req.headers["x-api-key"] === "good-key" || live.has(req.headers.authorization?.slice("Bearer ".length));
        return allowed ? send(200, { email: "ada@example.com" }) : send(401, { error: "invalid_token" });
      }
      default:
        return send(404, { error: "not_found" });
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.accountCalls = () => state.seen.filter((r) => r.path === "/api/v1/public/account");
  /** A sign-in as the CLI writes it. */
  state.signIn = (lifetimeMs = 86_400_000) => {
    const client_id = `cid_${randomUUID()}`;
    clients.set(client_id, "http://127.0.0.1:1/callback");
    const { access_token, refresh_token, token_type, scope } = pair(client_id);
    return { access_token, refresh_token, token_type, expires_at: new Date(Date.now() + lifetimeMs).toISOString(), client_id, scope, token_endpoint: at("token"), revocation_endpoint: at("revoke"), base_url: state.url };
    function at(name) {
      return `${state.url}/api/oauth/${name}`;
    }
  };
  state.close = () => new Promise((r) => (server.close(r), server.closeAllConnections()));
  return state;
}

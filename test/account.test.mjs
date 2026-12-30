import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AuthenticationError, Zebracat, login, logout, whoami } from "../dist/index.js";
import { startOAuth } from "./oauth-server.mjs";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SDK = new URL("../dist/index.js", import.meta.url).href;
const realEnv = { ...process.env };
const bin = mkdtempSync(join(tmpdir(), "zebracat-bin-"));
let server;
let home;

before(() => {
  // The person's browser: it follows the link and the redirect back.
  writeFileSync(join(bin, "xdg-open"), `#!${process.execPath}\nfetch(process.argv[2]).then((r) => r.text());\n`);
  chmodSync(join(bin, "xdg-open"), 0o755);
});
after(() => rmSync(bin, { recursive: true }));
beforeEach(async () => {
  server = await startOAuth();
  home = mkdtempSync(join(tmpdir(), "zebracat-home-"));
  Object.assign(process.env, { HOME: home, ZEBRACAT_BASE_URL: server.url, PATH: `${bin}:${realEnv.PATH}` });
  for (const name of ["ZEBRACAT_API_KEY", "CI", "SSH_CONNECTION", "SSH_TTY"]) delete process.env[name];
});
afterEach(async () => {
  await server.close();
  rmSync(home, { recursive: true });
  for (const name of Object.keys(process.env)) if (!(name in realEnv)) delete process.env[name];
  Object.assign(process.env, realEnv);
});

const file = (name = "credentials.json") => join(home, ".zebracat", name);
const stored = () => JSON.parse(readFileSync(file(), "utf8"));
function store(creds) {
  mkdirSync(join(home, ".zebracat"), { recursive: true, mode: 0o700 });
  writeFileSync(file(), JSON.stringify(creds, null, 2), { mode: 0o600 });
  return creds;
}
/** Run the command without a terminal. */
function run(args, stdin = "") {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { env: process.env }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr }));
    child.stdin.end(stdin);
  });
}
/** Run the command in a terminal. Each step waits for a text on the screen, then types. */
async function type(args, steps) {
  const child = spawn("script", ["-qfec", [process.execPath, CLI, ...args].join(" "), "/dev/null"], { env: process.env });
  let screen = "";
  child.stdout.on("data", (chunk) => (screen += chunk));
  const ended = new Promise((resolve) => child.once("close", resolve));
  for (const [text, answer] of steps) {
    for (const end = Date.now() + 10_000; !screen.includes(text); ) {
      assert.ok(Date.now() < end, `no "${text}" on the screen:\n${screen}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    child.stdin.write(typeof answer === "function" ? await answer(screen) : answer);
  }
  const code = await ended;
  return { code, screen };
}

test("a stored sign-in is used only when the code asks for it", async () => {
  store(server.signIn());
  assert.throws(() => new Zebracat(), /apiKey.*ZEBRACAT_API_KEY.*accessToken.*login.*auth: "account"/);
  assert.equal((await new Zebracat({ auth: "account" }).getAccount()).email, "ada@example.com");
});

test('ZEBRACAT_API_KEY is used by default, and auth: "account" wins over it', async () => {
  const { access_token } = store(server.signIn());
  process.env.ZEBRACAT_API_KEY = "good-key";
  await new Zebracat().getAccount();
  await new Zebracat({ auth: "account" }).getAccount();
  const [byKey, byAccount] = server.accountCalls();
  assert.equal(byKey.headers["x-api-key"], "good-key");
  assert.equal(byKey.headers.authorization, undefined);
  assert.equal(byAccount.headers.authorization, `Bearer ${access_token}`);
  assert.equal(byAccount.headers["x-api-key"], undefined);
});

test("auth with a key or token, or with another value, is an error", () => {
  assert.throws(() => new Zebracat({ auth: "account", apiKey: "k" }), /not both/);
  assert.throws(() => new Zebracat({ auth: "account", accessToken: "t" }), /not both/);
  assert.throws(() => new Zebracat({ auth: "oauth" }), /only be "account"/);
});

test("an accessToken function is called before each request", async () => {
  const tokens = [server.signIn().access_token, server.signIn().access_token];
  const waiting = [...tokens];
  const client = new Zebracat({ accessToken: async () => waiting.shift() });
  await client.getAccount();
  await client.getAccount();
  assert.deepEqual(server.accountCalls().map((r) => r.headers.authorization), tokens.map((t) => `Bearer ${t}`));
  await assert.rejects(client.getAccount(), /returned no token/);
  assert.throws(() => new Zebracat({ accessToken: () => "t", refreshToken: "r", clientId: "c" }), /refreshToken goes with/);
});

test("nobody signed in, or signed in to another server: an error, and no request", async () => {
  await assert.rejects(new Zebracat({ auth: "account" }).getAccount(), /Nobody is signed in.*login/);
  assert.equal(existsSync(join(home, ".zebracat")), false);
  store({ ...server.signIn(), base_url: "https://other.example.com" });
  await assert.rejects(new Zebracat({ auth: "account" }).getAccount(), /is for https:\/\/other\.example\.com/);
  assert.equal(server.seen.length, 0);
});

test("a token about to end is refreshed first, once for calls made together", async () => {
  const old = store({ ...server.signIn(60_000), later_field: "kept" });
  const client = new Zebracat({ auth: "account" });
  await Promise.all([client.getAccount(), client.getAccount(), new Zebracat({ auth: "account" }).getAccount()]);
  assert.equal(server.refreshes, 1);
  assert.ok(server.accountCalls().every((r) => r.headers.authorization !== `Bearer ${old.access_token}`));
  const now = stored();
  assert.notEqual(now.refresh_token, old.refresh_token);
  assert.equal(now.later_field, "kept");
  assert.ok(Date.parse(now.expires_at) > Date.now() + 80_000_000);
  assert.equal(statSync(file()).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(home, ".zebracat")), ["credentials.json"]);
});

test("a 401 refreshes once, and a second 401 is the answer", async () => {
  const { access_token } = store({ ...server.signIn(), expires_at: "0001-01-01T00:00:00Z" });
  server.live.delete(access_token);
  await new Zebracat({ auth: "account" }).getAccount();
  assert.equal(server.refreshes, 1);
  const always401 = async (url, init) => (String(url).endsWith("/account") ? new Response("{}", { status: 401 }) : fetch(url, init));
  await assert.rejects(new Zebracat({ auth: "account", fetch: always401 }).getAccount(), AuthenticationError);
  assert.equal(server.refreshes, 2);
});

test("a refused refresh says to sign in again and leaves the file", async () => {
  const creds = store(server.signIn(0));
  server.live.delete(creds.refresh_token);
  await assert.rejects(new Zebracat({ auth: "account" }).getAccount(), (err) => err instanceof AuthenticationError && /sign-in ended.*npx @zebracat\/sdk login/.test(err.message));
  assert.deepEqual(stored(), creds);
  assert.equal(existsSync(file("credentials.lock")), false);
});

test("processes that find the token expired together send one refresh and all succeed", async () => {
  store(server.signIn(0));
  server.tokenDelayMs = 300;
  const code = `import { Zebracat } from ${JSON.stringify(SDK)}; console.log((await new Zebracat({ auth: "account" }).getAccount()).email);`;
  const one = () => new Promise((resolve) => execFile(process.execPath, ["--input-type=module", "-e", code], { env: process.env }, (_err, stdout, stderr) => resolve(stdout + stderr)));
  assert.deepEqual(await Promise.all([one(), one(), one(), one()]), Array(4).fill("ada@example.com\n"));
  assert.equal(server.refreshes, 1);
  assert.equal(server.reuses, 0);
});

test("a refresh waits for a held lock, uses the token stored meanwhile, and takes over a stale lock", async () => {
  store(server.signIn(0));
  writeFileSync(file("credentials.lock"), "");
  const call = new Zebracat({ auth: "account" }).getAccount();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(server.refreshes, 0);
  store(server.signIn());
  rmSync(file("credentials.lock"));
  await call;
  assert.equal(server.refreshes, 0);

  store(server.signIn(0));
  writeFileSync(file("credentials.lock"), "");
  const old = new Date(Date.now() - 31_000);
  utimesSync(file("credentials.lock"), old, old);
  await new Zebracat({ auth: "account" }).getAccount();
  assert.equal(server.refreshes, 1);
});

test("login with the browser stores the sign-in, private, and ends the one before", async () => {
  const before = store(server.signIn());
  const result = await login({ method: "account", browser: true });
  assert.deepEqual(result, { method: "account", baseURL: server.url, account: { email: "ada@example.com" } });
  assert.deepEqual(Object.keys(stored()).sort(), Object.keys(before).sort());
  assert.equal(stored().base_url, server.url);
  assert.equal(statSync(file()).mode & 0o777, 0o600);
  assert.deepEqual(server.revoked, [before.refresh_token, before.access_token]);
  assert.ok(server.live.has(stored().access_token));
  assert.ok(server.seen.every((r) => !r.query.includes("zoa_") && !r.query.includes("zor_")));
});

test("login makes ~/.zebracat for this person only", async () => {
  await login({ apiKey: "good-key" });
  assert.equal(statSync(join(home, ".zebracat")).mode & 0o777, 0o700);
});

test("a redirect with another state is refused, and the sign-in goes on", async () => {
  writeFileSync(join(home, "browser.mjs"), `const link = new URL(process.argv[2]);
const wrong = await fetch(link.searchParams.get("redirect_uri") + "?code=stolen&state=wrong");
if (wrong.status === 400) await fetch(link);`);
  const spy = join(home, "bin");
  mkdirSync(spy);
  writeFileSync(join(spy, "xdg-open"), `#!/bin/sh\nexec ${process.execPath} ${join(home, "browser.mjs")} "$1"\n`, { mode: 0o755 });
  process.env.PATH = `${spy}:${process.env.PATH}`;
  assert.equal((await login({ method: "account", browser: true })).account.email, "ada@example.com");
});

test("a failed sign-in keeps the stored one", async () => {
  const before = store(server.signIn());
  server.deny = true;
  await assert.rejects(login({ method: "account", browser: true }), /You chose Deny/);
  server.deny = false;
  await assert.rejects(login({ method: "account", browser: true, timeoutMs: 1 }), /did not answer in time/);
  await assert.rejects(login({ apiKey: "bad-key" }), /not accepted/);
  server.registerStatus = 429;
  await assert.rejects(login({ method: "account", browser: true }), /Too many sign-ins/);
  server.metadata = { token_endpoint: "https://elsewhere.example.com/token" };
  await assert.rejects(login({ method: "account", browser: true }), /not on http/);
  assert.deepEqual(stored(), before);
  assert.deepEqual(server.revoked, []);
});

test("without a terminal nothing is asked", async () => {
  for (const [args, message] of [
    [["login"], /no terminal to ask how to sign in.*ZEBRACAT_API_KEY/],
    [["login", "--no-browser"], /no terminal to paste a code/],
    [["login", "--with-api-key"], /No API key came in on stdin/],
  ]) {
    const { code, stdout, stderr } = await run(args);
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, message);
  }
  assert.equal(existsSync(file()), false);
});

test("a piped API key is checked, stored and used", async () => {
  const { code, stdout } = await run(["login", "--with-api-key"], "good-key\n");
  assert.equal(code, 0);
  assert.match(stdout, /Signed in as ada@example\.com.*\nThis is an API key: videos spend your API dollar balance\./);
  assert.ok(!stdout.includes("good-key"));
  assert.deepEqual(stored(), { api_key: "good-key" });
  await new Zebracat({ auth: "account" }).getAccount();
  assert.equal(server.accountCalls().at(-1).headers["x-api-key"], "good-key");
});

test("whoami and logout", async () => {
  const creds = store(server.signIn());
  assert.deepEqual(await whoami(), { method: "account", baseURL: server.url, account: { email: "ada@example.com" } });
  assert.deepEqual(await logout(), { revoked: true });
  assert.equal(existsSync(file()), false);
  assert.deepEqual(server.revoked, [creds.refresh_token, creds.access_token]);
  assert.match((await run(["whoami"])).stderr, /Nobody is signed in/);
  store({ ...server.signIn(), revocation_endpoint: "http://127.0.0.1:1/revoke" });
  assert.deepEqual(await logout(), { revoked: false });
  assert.equal(existsSync(file()), false);
});

const terminal = { skip: process.platform !== "linux" && "uses the Linux `script` command" };

test("terminal: the menu's first choice is the account, the second a hidden API key", terminal, async () => {
  process.env.DISPLAY = ":0";
  const account = await type(["login"], [["Enter an API key", "\r"]]);
  assert.equal(account.code, 0, account.screen);
  assert.match(account.screen, /> Sign in with your Zebracat account \(opens your browser\)[^]*plan's credit[^]*API dollar balance/);
  assert.match(account.screen, /go to:\s+http[^]*Signed in as ada@example\.com/);
  assert.ok(stored().access_token);
  const key = await type(["login"], [["Enter an API key", "\x1b[B"], ["> Enter an API key", "\r"], ["Paste your API key", "good-key\r"]]);
  assert.equal(key.code, 0, key.screen);
  assert.ok(!key.screen.includes("good-key"));
  assert.deepEqual(stored(), { api_key: "good-key" });
});

test("terminal: over SSH the link is opened elsewhere and the code pasted", terminal, async () => {
  process.env.SSH_CONNECTION = "1 2 3 4";
  const paste = async (screen) => `${await (await fetch(screen.split(/\s+/).find((word) => word.startsWith("http")))).text()}\r`;
  const { code, screen } = await type(["login", "--no-browser"], [["paste the code", paste]]);
  assert.equal(code, 0, screen);
  assert.equal(stored().base_url, server.url);
});

test("terminal: Esc and Ctrl-C cancel and save nothing", terminal, async () => {
  for (const steps of [[["Enter an API key", "\x1b"]], [["Enter an API key", "\x03"]], [["Enter an API key", "2"], ["Paste your API key", "\x03"]]]) {
    const { code, screen } = await type(["login"], steps);
    assert.equal(code, 130, screen);
    assert.match(screen, /Cancelled\. Nothing was saved\./);
  }
  assert.equal(existsSync(file()), false);
});

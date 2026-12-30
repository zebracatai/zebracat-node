#!/usr/bin/env node
import { parseArgs } from "node:util";
import { ZebracatError, login, logout, whoami, VERSION } from "./index.js";
import type { SignIn } from "./index.js";
import { CancelledError } from "./prompt.js";

const HELP = `Usage: npx @zebracat/sdk <command>

  login                  Sign in: with your Zebracat account, or with an API key
    --web                Your account, in the browser (spends your plan's credit)
    --no-browser         Your account: open the link anywhere and paste the code
    --with-api-key       An API key, typed hidden or piped in (spends your API dollar balance)
  whoami                 Show who is signed in
  logout                 Sign out here and on the server

The sign-in is stored in ~/.zebracat/credentials.json and shared with the Zebracat CLI.
Use it in your code with: new Zebracat({ auth: "account" })
ZEBRACAT_BASE_URL points every command at another server.`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      web: { type: "boolean" },
      "no-browser": { type: "boolean" },
      "with-api-key": { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [command, ...rest] = positionals;
  if (values.version) return console.log(VERSION);
  if (values.help || !command) return console.log(HELP);
  if (rest.length) throw new ZebracatError(`Unexpected argument: ${rest[0]}. A key is never an argument, because the shell keeps a history: use --with-api-key.`);
  if (command === "login") {
    if (values["with-api-key"] && (values.web || values["no-browser"])) throw new ZebracatError("Pick one: --with-api-key, or --web / --no-browser.");
    if (values.web && values["no-browser"]) throw new ZebracatError("Pick one: --web or --no-browser.");
    const browser = values.web ? true : values["no-browser"] ? false : undefined;
    const method = values["with-api-key"] ? "api_key" : browser !== undefined ? "account" : undefined;
    const apiKey = method === "api_key" && !process.stdin.isTTY ? await pipedLine() : undefined;
    show(await login({ method, browser, apiKey }));
    if (process.env.ZEBRACAT_API_KEY) {
      console.log('ZEBRACAT_API_KEY is set too: new Zebracat() uses that key, and new Zebracat({ auth: "account" }) uses this sign-in.');
    } else {
      console.log('Use it in your code: new Zebracat({ auth: "account" })');
    }
  } else if (command === "whoami") {
    show(await whoami());
  } else if (command === "logout") {
    const { revoked } = await logout();
    console.log(revoked ? "Signed out here and on the server." : "Signed out on this computer.");
    if (process.env.ZEBRACAT_API_KEY) console.log("ZEBRACAT_API_KEY is still set: unset it to stop using that key.");
  } else {
    throw new ZebracatError(`Unknown command: ${command}.\n\n${HELP}`);
  }
}

function show({ method, account, baseURL }: SignIn): void {
  console.log(`Signed in as ${account.email} (${baseURL}).`);
  console.log(method === "account" ? "Videos spend your plan's credit." : "This is an API key: videos spend your API dollar balance.");
}

async function pipedLine(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  const key = text.trim();
  if (!key) throw new ZebracatError("No API key came in on stdin. Nothing was saved.");
  return key;
}

main().catch((err: unknown) => {
  console.error((err as Error)?.message ?? err);
  process.exitCode = err instanceof CancelledError ? 130 : 1;
});

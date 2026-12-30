export { Zebracat, DEFAULT_BASE_URL, retryAfterSeconds } from "./client.js";
export type { ClientOptions, OAuthTokens, TaskView, UploadLinkStored, UploadWithLinkParams, WaitOptions } from "./client.js";
export {
  ZebracatError,
  APIConnectionError,
  APITimeoutError,
  APIError,
  BadRequestError,
  AuthenticationError,
  InsufficientFundsError,
  PermissionDeniedError,
  NotFoundError,
  ConflictError,
  RateLimitError,
  InternalServerError,
  VideoFailedError,
  WaitTimeoutError,
} from "./errors.js";
export type { ErrorBody } from "./errors.js";
export type { Account, LoginOptions, OperationMeta, RequestOptions, SignIn } from "./types.js";
export { OPERATIONS, OPERATION_IDS } from "./generated/operations.js";
export type { components, operations, paths } from "./generated/schema.js";
export { VERSION } from "./version.js";
export { Zebracat as default } from "./client.js";

import type { components } from "./generated/schema.js";
import type { LoginOptions, SignIn } from "./types.js";

/** Every schema of the API by name, e.g. `Schemas["TaskView"]`. */
export type Schemas = components["schemas"];

/**
 * Sign a person in and store it in `~/.zebracat/credentials.json` (shared with the Zebracat CLI), for
 * `new Zebracat({ auth: "account" })`. At a terminal it offers the browser or an API key; the browser link is printed
 * to stderr. A failed sign-in leaves the stored one as it was. Node only.
 */
export async function login(options?: LoginOptions): Promise<SignIn> {
  return (await import("./login.js")).login(options);
}

/** Who the stored sign-in belongs to, read from the API. Node only. */
export async function whoami(options?: Pick<LoginOptions, "baseURL" | "fetch">): Promise<SignIn> {
  return (await import("./login.js")).whoami(options);
}

/** Remove the stored sign-in and end it on the server (`revoked`). It signs the Zebracat CLI out too. Node only. */
export async function logout(options?: Pick<LoginOptions, "fetch">): Promise<{ revoked: boolean }> {
  return (await import("./login.js")).logout(options);
}

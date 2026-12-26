import {apiFailure, ok} from "./api-result.js";

export const AUTH_STATE_KEY = "reorsg.authorization.pending";

export function consumeAuthorizationCallback(href, {
  clientOrigin, apiOrigin, replaceUrl, storage, decodeAuthorizationCode, now, validate,
}) {
  const url = new URL(href);
  if (url.origin !== clientOrigin || url.pathname !== "/auth/callback/") return ok(null);
  const codes = url.searchParams.getAll("code");
  const states = url.searchParams.getAll("state");
  replaceUrl(clientOrigin + "/auth/callback/");
  const saved = storage.getItem(AUTH_STATE_KEY);
  storage.removeItem(AUTH_STATE_KEY);
  if (!saved || codes.length !== 1 || states.length !== 1) return apiFailure("invalid_authentication_callback");
  if (typeof decodeAuthorizationCode !== "function") return apiFailure("authorization_code_contract_pending");
  const verified = validate("pending", saved, states[0], clientOrigin, apiOrigin, now());
  if (!verified.ok) return verified;
  const code = decodeAuthorizationCode(codes[0]);
  return validate("request", code instanceof Uint8Array ? Array.from(code) : null, clientOrigin, verified.value);
}

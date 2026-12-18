import {ok, apiFailure} from "./api-result.js";
import {httpsOrigin} from "./api-policy.js";
import {AUTH_STATE_KEY, consumeAuthorizationCallback} from "./authorization-callback.js";

import {rustCore} from "../shared/rust-core.js";

const AUTH_RANDOM_BYTES = 32;

export class AuthorizationFlow {
  #core = new (rustCore().AuthorizationCore)();
  get busy() { return this.#core.busy(); }
  set busy(value) { this.#core.set_busy(value); }
  #call(method, ...args) { return JSON.parse(this.#core.call(method, JSON.stringify(args))); }
  constructor(api, {
    clientOrigin,
    storage = {
      getItem: key => sessionStorage.getItem(key),
      setItem: (key, value) => sessionStorage.setItem(key, value),
      removeItem: key => sessionStorage.removeItem(key),
    },
    cryptoProvider = crypto,
    createAuthorizationUrl,
    decodeAuthorizationCode,
    navigate = url => location.assign(url),
    replaceUrl = url => history.replaceState(null, "", url),
    now = () => Date.now(),
  }) {
    this.api = api;
    this.configuration = httpsOrigin(clientOrigin);
    this.clientOrigin = this.configuration.value;
    this.storage = storage;
    this.crypto = cryptoProvider;
    this.createAuthorizationUrl = createAuthorizationUrl;
    this.decodeAuthorizationCode = decodeAuthorizationCode;
    this.navigate = navigate;
    this.replaceUrl = replaceUrl;
    this.now = now;
    this.busy = false;
  }

  async #createPending() {
    const state = rustCore().authorization_base64url(this.crypto.getRandomValues(new Uint8Array(AUTH_RANDOM_BYTES)));
    const verifier = rustCore().authorization_base64url(this.crypto.getRandomValues(new Uint8Array(AUTH_RANDOM_BYTES)));
    // PKCE S256 = rustCore().authorization_base64url(SHA-256(ASCII(verifier))), without padding.
    const hash = await this.crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const challenge = rustCore().authorization_base64url(new Uint8Array(hash));
    return {state, verifier, challenge};
  }

  #authorizationUrl(pending) {
    const href = this.createAuthorizationUrl({
      authorization_endpoint: this.api.origin + "/auth/authorize",
      redirect_uri: this.clientOrigin + "/auth/callback/",
      state: pending.state,
      code_challenge: pending.challenge,
      code_challenge_method: "S256",
    });
    const url = new URL(href);
    return this.#call("destination", Object.fromEntries(["origin","pathname","username","password","hash","href"].map(key => [key,url[key]])), this.api.origin);
  }

  async #prepareNavigation(epoch) {
    const pending = await this.#createPending();
    const url = this.#authorizationUrl(pending);
    if (!url.ok) return url;
    if (this.api.session.state.principal_epoch !== epoch) return apiFailure("stale_authentication");
    this.storage.setItem(AUTH_STATE_KEY, JSON.stringify({
      state: pending.state,
      verifier: pending.verifier,
      created_at: this.now(),
      client_origin: this.clientOrigin,
      public_api_origin: this.api.origin,
    }));
    this.navigate(url.value);
    return ok(null);
  }

  async begin() {
    if (!this.configuration.ok) return this.configuration;
    if (this.busy) return apiFailure("authentication_pending");
    // URL serialization belongs to the authorization page's confirmed contract.
    if (typeof this.createAuthorizationUrl !== "function") return apiFailure("authorization_url_contract_pending");
    this.busy = true;
    const epoch = this.api.session.beginAuthentication();
    let result;
    try {
      result = await this.#prepareNavigation(epoch);
    } catch {
      result = apiFailure("authentication_preparation_failed");
    }
    if (!result.ok) {
      try { this.storage.removeItem(AUTH_STATE_KEY); }
      catch { result = apiFailure("authentication_storage_failed"); }
      this.#disconnectIfCurrent(epoch);
    }
    this.busy = false;
    return result;
  }

  #disconnectIfCurrent(epoch) {
    if (this.api.session.state.principal_epoch === epoch) this.api.session.disconnect();
  }

  #consumePending(href) {
    return consumeAuthorizationCallback(href, {
      clientOrigin:this.clientOrigin,
      apiOrigin:this.api.origin,
      replaceUrl:url => this.replaceUrl(url),
      storage:this.storage,
      decodeAuthorizationCode:typeof this.decodeAuthorizationCode === "function"
        ? code => this.decodeAuthorizationCode(code) : undefined,
      now:() => this.now(),
      validate:(...args) => this.#call(...args),
    });
  }

  async consumeCallback(href) {
    if (!this.configuration.ok) return this.configuration;
    if (this.busy) return apiFailure("authentication_pending");
    let request;
    try { request = this.#consumePending(href); }
    catch { return apiFailure("invalid_authentication_callback"); }
    if (!request.ok || request.value === null) return request;
    this.busy = true;
    const epoch = this.api.session.beginAuthentication();
    try {
      const result = await this.api.call("ExchangeAuthorizationCode", request.value);
      if (!result.ok) {
        this.#disconnectIfCurrent(epoch);
        return result;
      }
      const accepted = this.api.session.completeAuthentication(epoch, result.value);
      if (!accepted.ok) this.#disconnectIfCurrent(epoch);
      return accepted.ok ? ok(true) : accepted;
    } finally {
      this.busy = false;
    }
  }

  cancel() {
    try { this.storage.removeItem(AUTH_STATE_KEY); }
    catch { return apiFailure("authentication_storage_failed"); }
    finally { this.api.session.disconnect(); }
    return ok(null);
  }
}

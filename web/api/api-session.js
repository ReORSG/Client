import {ok, apiFailure} from "./api-result.js";
import {bigIntAsString} from "./protobuf-codec.js";
import {rustCore} from "../shared/rust-core.js";

export function uint64(value, {player = false, nonzero = false} = {}) {
  const input = bigIntAsString(value);
  return JSON.parse(rustCore().validate_decimal_id(JSON.stringify(input) ?? "null", player, nonzero));
}

export class ApiSession {
  #core = new (rustCore().SessionCore)();
  #requests = new Set();
  #listeners = new Set();

  get state() { return Object.freeze(JSON.parse(this.#core.state())); }
  get connected() { return this.#core.connected(); }

  onChange(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #finishTransition() {
    for (const controller of this.#requests) controller.abort();
    this.#requests.clear();
    const epoch = this.#core.finish_transition();
    for (const listener of this.#listeners) listener(this.state);
    return epoch;
  }

  beginAuthentication() {
    this.#core.begin_authentication();
    return this.#finishTransition();
  }

  completeAuthentication(epoch, {access_token, player_id}) {
    const response = {access_token: typeof access_token === "string" ? access_token : null,
      player_id: bigIntAsString(player_id)};
    const result = JSON.parse(this.#core.complete_authentication(epoch, JSON.stringify(response)));
    return result.ok ? ok(this.#finishTransition()) : result;
  }

  disconnect() {
    this.#core.disconnect();
    this.#finishTransition();
  }

  capture() {
    const result = JSON.parse(this.#core.capture());
    if (result.ok) Object.freeze(result.value);
    return result;
  }

  isCurrent(snapshot) { return this.#core.is_current(JSON.stringify(snapshot)); }

  request(controller, snapshot) {
    if (!this.isCurrent(snapshot)) return apiFailure("stale_request");
    this.#requests.add(controller);
    return ok(() => this.#requests.delete(controller));
  }
}

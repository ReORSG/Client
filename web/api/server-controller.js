import {apiFailure} from "./api-result.js";
import {stringifyApiValue} from "./protobuf-codec.js";
import {rustCore} from "../shared/rust-core.js";

export class ServerController {
  #core = new (rustCore().ServerControllerCore)();
  #reads = new Map();
  #listeners = new Set();

  constructor(api) {
    this.api = api;
    this.session = api.session;
    this.unsubscribe = this.session.onChange(() => this.#invalidate());
  }
  #call(method, ...args) {
    return JSON.parse(this.#core.call(method, stringifyApiValue(args)));
  }
  #invalidate() {
    for (const request of this.#reads.values()) request.abort();
    this.#reads.clear();
    this.#call("invalidate");
    this.#notify();
  }
  onChange(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  #notify() { for (const listener of this.#listeners) listener(); }
  #finishOperation(method, ...args) {
    const result = this.#call(method, ...args);
    if (result.kind !== "stale_response") this.#notify();
    return result;
  }
  cached(key) { return this.#call("cached", key); }
  operation(key) { return this.#call("operation", key); }
  history() { return this.#call("history"); }
  #contract(method, mutating) {
    const found = this.api.codec.method(method);
    if (!found.ok) return found;
    const contract = found.value;
    if (contract.mutating !== mutating || contract.stream || contract.auth !== "bearer") return apiFailure("wrong_rpc_kind");
    return found;
  }
  async read(key, method, input = {}) {
    const contract = this.#contract(method, false);
    if (!contract.ok) return contract;
    const requestInput = structuredClone(input), principal = this.session.state;
    const request = new AbortController();
    this.#reads.get(key)?.abort();
    const started = this.#call("beginRead", key, method, requestInput, principal);
    if (!started.ok) return started;
    const epoch = started.value;
    this.#reads.set(key, request);
    try {
      const response = await this.api.call(method, requestInput, {signal: request.signal});
      const result = this.#call("finishRead", key, epoch, response, this.session.isCurrent(principal));
      if (result.ok) this.#notify();
      return result;
    } finally {
      this.#call("endRead", key, epoch);
      if (this.#reads.get(key) === request) this.#reads.delete(key);
    }
  }
  async change(key, method, input = {}, options = {}) {
    const contract = this.#contract(method, true);
    if (!contract.ok) return contract;
    const available = this.#call("canChange", key);
    if (!available.ok) return available;
    const prepared = this.api.prepare(method, input);
    if (!prepared.ok) return prepared;
    const principal = this.session.state;
    const started = this.#call("beginChange", key, method, input, principal);
    if (!started.ok) return started;
    this.#notify();
    const response = await this.api.call(method, input, options);
    return this.#finishOperation("finishChange", key, started.value, response, this.session.isCurrent(principal));
  }
  async resynchronize(key, method, input = {}) {
    const started = this.#call("beginSync", key, method, input);
    if (!started.ok) return started;
    this.#notify();
    const response = await this.read(key, method, input);
    return this.#finishOperation("finishSync", key, started.value, response);
  }

  bindSceneAction(runtime, scene, reference, {method, key, request, onSuccess = () => {}, allowTransition = false}) {
    const found = this.api.codec.method(method);
    if (!found.ok) return found;
    if (found.value.auth !== "bearer" || found.value.stream) return apiFailure("wrong_rpc_kind");
    return runtime.registerBinding(scene, reference, async context => {
      if (!this.session.connected) return apiFailure("server_connection_required");
      const principal = this.session.state;
      const input = request(context);
      const resource = typeof key === "function" ? key(input) : key;
      if (typeof resource !== "string" || !resource) return apiFailure("resource_key_required");
      const result = found.value.mutating
        ? await this.change(resource, method, input)
        : await this.read(resource, method, input);
      if (!result.ok) return result;
      if (!this.session.isCurrent(principal)) return apiFailure("stale_response");
      await onSuccess(result.value);
      if (!this.session.isCurrent(principal)) return apiFailure("stale_response");
      return {...result, allowTransition};
    });
  }

  destroy() {
    this.unsubscribe();
    this.#invalidate();
    this.#listeners.clear();
  }
}

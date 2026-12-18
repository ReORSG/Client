import {ok, apiFailure} from "./api-result.js";
import {apiPolicy, httpsOrigin} from "./api-policy.js";
import {cancelStreamReader, protobufFrames} from "./protobuf-stream.js";

import {rustCore} from "../shared/rust-core.js";

const HTTP_OK = 200;
export class PublicApi {
  constructor({origin, session, codec, fetchRpc, timeoutMs, maxResponseBytes}) {
    this.configuration = httpsOrigin(origin);
    this.origin = this.configuration.value;
    this.session = session;
    this.codec = codec;
    this.fetchRpc = fetchRpc;
    this.timeoutMs = timeoutMs;
    this.maxResponseBytes = maxResponseBytes;
    const limits = apiPolicy("limits", timeoutMs, maxResponseBytes);
    if (!limits.ok) this.configuration = limits;
  }

  prepare(method, input = {}) {
    if (!this.configuration.ok) return this.configuration;
    const found = this.codec.method(method);
    if (!found.ok) return found;
    const contract = found.value;
    const checked = apiPolicy("request", method, contract, input);
    if (!checked.ok) return checked;
    const captured = contract.auth === "bearer" ? this.session.capture() : ok(this.session.state);
    if (!captured.ok) return captured;
    const snapshot = captured.value;
    const payload = apiPolicy("payload", contract, snapshot, input);
    if (!payload.ok) return payload;
    const encoded = this.codec.encode(contract.request, payload.value);
    if (!encoded.ok) return encoded;
    return ok({method, contract, snapshot, bytes: encoded.value});
  }

  #lifetime(snapshot, signal) {
    const controller = new AbortController();
    const registered = this.session.request(controller, snapshot);
    if (!registered.ok) return registered;
    const abort = () => controller.abort();
    const timer = setTimeout(abort, this.timeoutMs);
    const clearHeaderTimeout = () => clearTimeout(timer);
    signal?.addEventListener("abort", abort, {once: true});
    if (signal?.aborted) controller.abort();
    return ok({
      controller,
      clearHeaderTimeout,
      dispose: () => {
        clearHeaderTimeout();
        signal?.removeEventListener("abort", abort);
        registered.value();
        controller.abort();
      },
    });
  }

  async #open(prepared, lifetime) {
    const {snapshot, method, bytes} = prepared;
    const signal = lifetime.controller.signal;
    if (signal.aborted) return apiFailure("cancelled");
    let response;
    try {
      response = await this.fetchRpc(this.origin, method, bytes, snapshot.access_token ?? null, signal);
    } catch {
      const kind = this.session.isCurrent(snapshot) ? "transport_failed" : "stale_response";
      return apiFailure(kind, {sent: true});
    }
    if (!this.session.isCurrent(snapshot)) return apiFailure("stale_response", {sent: true});
    const header = apiPolicy("headers", method, response.status,
      response.headers.get("Content-Encoding"), response.headers.get("Content-Type"));
    if (!header.ok) {
      if (header.kind === "unauthenticated") this.session.disconnect();
      return header;
    }
    if (header.value.success) return ok(response);
    const body = await this.#readBody(response, signal);
    if (!body.ok) return body;
    if (!this.session.isCurrent(snapshot)) return apiFailure("stale_response", {sent: true});
    // Arena errors share protobuf field numbers with common errors; keep their semantics unclassified.
    const decoded = header.value.decode_error ? this.codec.decode("ApiErrorResponse", body.value) : null;
    return apiFailure("http_error", {
      sent: true,
      status: response.status,
      detail: decoded?.ok ? decoded.value : null,
    });
  }

  async #readBody(response, signal) {
    if (!response.body) return apiFailure("missing_response_body", {sent: true, status: response.status});
    const reader = response.body.getReader();
    const buffer = new (rustCore().ApiResponseBody)(this.maxResponseBytes);
    try {
      while (true) {
        const {value, done} = await reader.read();
        if (signal.aborted) return apiFailure("cancelled", {sent: true});
        if (done) break;
        if (!buffer.append(value)) return apiFailure("response_memory_budget_exceeded", {sent:true});
      }
      return ok(buffer.take());
    } catch {
      return apiFailure("response_read_failed", {sent: true, status: response.status});
    } finally {
      await cancelStreamReader(reader);
      reader.releaseLock();
      buffer.free();
    }
  }

  async call(method, input = {}, {signal} = {}) {
    const prepared = this.prepare(method, input);
    if (!prepared.ok) return prepared;
    if (prepared.value.contract.stream) return apiFailure("stream_method_requires_subscription");
    const lifetime = this.#lifetime(prepared.value.snapshot, signal);
    if (!lifetime.ok) return lifetime;
    try {
      const opened = await this.#open(prepared.value, lifetime.value);
      if (!opened.ok) return opened;
      const body = await this.#readBody(opened.value, lifetime.value.controller.signal);
      if (!body.ok) return body;
      if (!this.session.isCurrent(prepared.value.snapshot)) return apiFailure("stale_response", {sent: true});
      const decoded = this.codec.decode(prepared.value.contract.response, body.value);
      return decoded.ok ? decoded : apiFailure("invalid_response", {sent: true, status: HTTP_OK});
    } finally {
      lifetime.value.dispose();
    }
  }

  async *subscribe(input, {signal, maxFrameBytes}) {
    const prepared = this.prepare("SubscribeGuildBattleUpdates", input);
    if (!prepared.ok) { yield prepared; return; }
    const lifetime = this.#lifetime(prepared.value.snapshot, signal);
    if (!lifetime.ok) { yield lifetime; return; }
    try {
      const opened = await this.#open(prepared.value, lifetime.value);
      if (!opened.ok) { yield opened; return; }
      lifetime.value.clearHeaderTimeout();
      const options = {signal: lifetime.value.controller.signal, maxFrameBytes};
      for await (const frame of protobufFrames(opened.value.body, options)) {
        if (!frame.ok) { yield frame; return; }
        if (!this.session.isCurrent(prepared.value.snapshot)) {
          yield apiFailure("stale_response", {sent: true});
          return;
        }
        const decoded = this.codec.decode("GuildBattleScoreUpdate", frame.value);
        if (!decoded.ok) {
          yield apiFailure("invalid_stream_message", {sent: true});
          return;
        }
        yield decoded;
      }
    } finally {
      lifetime.value.dispose();
    }
  }
}

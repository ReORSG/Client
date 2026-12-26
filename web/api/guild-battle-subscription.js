import {ok, apiFailure} from "./api-result.js";
import {uint64} from "./api-session.js";
import {rustCore} from "../shared/rust-core.js";

function pause(milliseconds, signal) {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, {once: true});
  });
}

export class GuildBattleSubscription {
  #core = new (rustCore().GuildBattleSubscriptionCore)();
  #controller = null;
  #listeners = new Set();

  constructor(api) {
    this.api = api;
    this.unsubscribe = api.session.onChange(() => this.stop());
  }

  get state() { return JSON.parse(this.#core.state()); }

  onChange(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #call(method, ...args) { return JSON.parse(this.#core.call(method, JSON.stringify(args))); }

  #publish() {
    for (const listener of this.#listeners) listener(this.state);
  }

  start(battleId, {maxFrameBytes}) {
    const id = uint64(battleId, {nonzero: true});
    if (!id.ok) return id;
    const principal = this.api.session.capture();
    if (!principal.ok) return principal;
    if (!rustCore().valid_protobuf_frame_budget(maxFrameBytes)) {
      return apiFailure("stream_memory_budget_required");
    }
    this.stop();
    const controller = new AbortController();
    const generation = this.#core.generation();
    this.#controller = controller;
    const current = () => !controller.signal.aborted
      && generation === this.#core.generation() && this.api.session.isCurrent(principal.value);
    return ok(this.#run(id.value, maxFrameBytes, controller.signal, current, principal.value));
  }

  async #subscribe(id, maxFrameBytes, signal, current) {
    for await (const result of this.api.subscribe({guild_battle_id: id}, {signal, maxFrameBytes})) {
      if (!current()) return apiFailure("cancelled");
      if (!result.ok) return result;
      const updated = this.#call("update", result.value);
      if (!updated.ok) return updated;
      this.#publish();
    }
    return apiFailure("stream_disconnected", {sent: true});
  }

  async #run(id, maxFrameBytes, signal, current, principal) {
    while (current()) {
      this.#call("begin", id, principal);
      this.#publish();
      const result = await this.api.call("GetGuildBattleStatus", {guild_battle_id: id}, {signal});
      if (!current()) return;
      let failure = result;
      if (result.ok) {
        this.#call("snapshot", result.value);
        this.#publish();
        failure = await this.#subscribe(id, maxFrameBytes, signal, current);
        if (!current()) return;
      }
      const delay = this.#call("disconnected", failure.kind).value;
      this.#publish();
      await pause(delay, signal);
      if (current()) this.#call("retry");
    }
  }

  stop() {
    this.#core.stop();
    this.#controller?.abort();
    this.#controller = null;
    this.#publish();
  }

  complete() { this.stop(); }

  destroy() {
    this.stop();
    this.unsubscribe();
    this.#listeners.clear();
  }
}

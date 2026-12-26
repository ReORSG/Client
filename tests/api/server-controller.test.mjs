import "../support/wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {ApiSession} from "../../web/api/api-session.js";
import {ServerController} from "../../web/api/server-controller.js";

function setup() {
  const session = new ApiSession();
  const epoch = session.beginAuthentication();
  session.completeAuthentication(epoch, {access_token: "synthetic", player_id: "1"});
  const pending = [];
  const api = {session,
    codec: {method: () => ({ok: true, value: {mutating: false, stream: false, auth: "bearer"}})},
    call: () => new Promise(resolve => pending.push(resolve)),
  };
  return {session, pending, controller: new ServerController(api)};
}

test("older response cannot replace the newer snapshot", async () => {
  const {controller, pending} = setup();
  const first = controller.read("party", "GetArenaParty");
  const second = controller.read("party", "GetArenaParty");
  pending[1]({ok: true, value: {revision: 2}});
  assert.equal((await second).ok, true);
  pending[0]({ok: true, value: {revision: 1}});
  assert.equal((await first).kind, "stale_response");
  assert.equal(controller.cached("party").value.revision, 2);
  const snapshot = controller.cached("party");
  snapshot.value.revision = 99;
  assert.equal(controller.cached("party").value.revision, 2);
});

test("principal switch rejects an in-flight completion", async () => {
  const {session, controller, pending} = setup();
  const request = controller.read("party", "GetArenaParty");
  session.disconnect();
  pending[0]({ok: true, value: {revision: 1}});
  assert.equal((await request).kind, "stale_response");
  assert.equal(controller.cached("party"), null);
});

test("request snapshot retains the submitted input during I/O", async () => {
  const {controller, pending} = setup();
  const input = {guild_id: "1"};
  const request = controller.read("guild", "GetGuildDetail", input);
  input.guild_id = "2";
  pending[0]({ok: true, value: {guild_id: "1"}});
  await request;
  assert.equal(controller.cached("guild").input.guild_id, "1");
});

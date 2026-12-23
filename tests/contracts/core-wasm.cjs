const path = require("node:path");
const core = require(path.resolve(process.argv[2]));
core.verify_core_contract();
const assert = require("node:assert/strict");
const bytes = new Uint8Array(56);
const header = new DataView(bytes.buffer);
header.setUint16(0, 0x8000);
header.setUint16(2, 34);
bytes.set([2, 18, 4, 1], 4);
header.setUint32(8, 22050);
header.setUint32(12, 4);
header.setUint16(18, 0x0300);
bytes.set(new TextEncoder().encode("(c)CRI"), 32);
bytes.set([0, 1, 0x17, 0x8f], 38);
const adx = new core.AdxStream(bytes);
assert.equal(adx.channel_count(), 1);
assert.deepEqual(Array.from(adx.next_pcm()), [2, 2, 14, 14, -16, -16, -2, -2].map(n => n / 32768));
assert.equal(adx.finished(), true);
adx.reset();
assert.equal(adx.finished(), false);
adx.free();
assert.equal(JSON.parse(core.quest_storage("null", "allocateRun", "[]")).ok, false);
const initialized = {initialized:true,quest_clear_flags:{},story_read_flags:{},applied_runs:[],
  next_run_id:1,offline_balance_revision:0,balances:{1:0,2:0,3:0,4:0},results:{},
  episode_pt_by_character_id:{},quest_entry_pending:null,kuu_access:null};
const allocated = JSON.parse(core.quest_storage(JSON.stringify(initialized), "allocateRun",
  JSON.stringify([{item_amounts:{4:3},episode_pt_by_character_id:{1001:100}}])));
assert.equal(allocated.ok, true, allocated.error);
assert.equal(allocated.value.answer, 1);
const finalized = JSON.parse(core.quest_storage(JSON.stringify(allocated.value.state), "finalize",
  JSON.stringify([1, 7, [{item_id:4,count:3}], []])));
assert.equal(finalized.ok, true, finalized.error);
const received = JSON.parse(core.quest_storage(JSON.stringify(finalized.value.state), "receive", "[1]"));
assert.equal(received.value.state.balances[4], 3);
assert.deepEqual(JSON.parse(core.quest_storage(JSON.stringify(received.value.state), "receive", "[1]")), received);
console.log("Shared quest, PRNG and packed replay contracts passed on WASM");
const questDefaults = {schema_version:1,auto_mode:"manual",speed_multiplier:1};
assert.deepEqual(JSON.parse(core.quest_start_settings("",false)).value,questDefaults);
const invalidSpeed = '{"schema_version":1,"auto_mode":"auto","speed_multiplier":3}';
assert.deepEqual(JSON.parse(core.quest_start_settings(invalidSpeed,false)).value,{...questDefaults,auto_mode:"auto"});
assert.equal(JSON.parse(core.quest_start_settings(invalidSpeed,true)).ok,false);

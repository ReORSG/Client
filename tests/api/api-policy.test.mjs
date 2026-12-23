import "../support/wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {ApiSession} from "../../web/api/api-session.js";
import {httpsOrigin} from "../../web/api/api-policy.js";
import {PublicApi} from "../../web/api/public-api.js";
import {ProtobufCodec} from "../../web/api/protobuf-codec.js";
import {AuthorizationFlow} from "../../web/api/api-authorization.js";
import {clientDataUrl,download,expectedManifest} from "../../web/game-data/catalog/asset-source.js";
import {assetPolicy,readBoundedBody} from "../../web/shared/io.js";

test("static body buffering cancels a stream when it exceeds its manifest size", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(Uint8Array.of(1, 2)); },
    cancel() { cancelled = true; },
  });
  assert.equal((await readBoundedBody(new Response(stream), 1)).diagnostic, "size_mismatch");
  assert.equal(cancelled, true);
  assert.equal((await readBoundedBody(new Response(""), 0)).value.length, 0);
  assert.equal((await readBoundedBody(new Response("a"), 0)).ok, false);
});

test("aborting a bounded download cancels a stalled body without returning partial data", async () => {
  const controller = new AbortController();
  let cancelled;
  let firstChunk;
  const receiving = new Promise(resolve => { firstChunk = resolve; });
  const stream = new ReadableStream({
    start(source) { source.enqueue(Uint8Array.of(1)); },
    cancel(reason) { cancelled = reason; },
  });
  const read = readBoundedBody(new Response(stream), 2, firstChunk, controller.signal);
  assert.equal(await receiving, 1);
  controller.abort();
  await assert.rejects(read, {name:"AbortError"});
  assert.equal(cancelled, controller.signal.reason);
  assert.equal(stream.locked, false);
});

test("WASM static manifest policy uses the original JSON text", () => {
  const hash = "a".repeat(64);
  const valid = JSON.stringify({version:hash, files:[{path:"app.js", size_bytes:1, sha256:hash}]});
  assert.deepEqual(assetPolicy("manifest", valid).value.files[0].parts, ["game", "app.js"]);
  assert.equal(assetPolicy("manifest", valid.replace('"path":', '"path":"other.js","path":')).ok, false);
});

test("GameAssets data and verification metadata stay on the Client origin", async t => {
  const oldFetch=globalThis.fetch,oldLocation=Object.getOwnPropertyDescriptor(globalThis,"location");
  t.after(()=>{globalThis.fetch=oldFetch;if(oldLocation)Object.defineProperty(globalThis,"location",oldLocation);else delete globalThis.location;});
  const origin="https://client.invalid";
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin}});
  const requests=[];
  let finalOrigin=origin;
  globalThis.fetch=async (url,options)=>{
    requests.push(String(url));
    assert.equal(options.redirect,"error");
    assert.equal(options.mode,"same-origin");
    const response=new Response("{}");
    Object.defineProperty(response,"url",{value:finalOrigin + new URL(url).pathname});
    return response;
  };
  const source={schema_version:2,commit_sha:"a".repeat(40),release_tag:null};
  assert.throws(()=>clientDataUrl("./assets/../secret"));
  assert.equal((await download("https://other.invalid/data",100)).ok,false);
  assert.equal(requests.length,0);
  assert.equal((await expectedManifest(source)).ok,true);
  assert.equal((await download(origin+"/asset_dictionary_sha256.json",100)).ok,true);
  assert.equal((await download(clientDataUrl("./assets/quest/1.json"),100)).ok,true);
  assert.deepEqual(requests,[
    origin+"/game_assets_manifest.json",origin+"/asset_dictionary_sha256.json",origin+"/assets/quest/1.json"
  ]);
  finalOrigin="https://other.invalid";
  assert.equal((await expectedManifest(source)).ok,false);
});

function api(status, contentType, chunks, maxResponseBytes = 16) {
  const session = new ApiSession();
  session.completeAuthentication(session.beginAuthentication(), {access_token:"synthetic",player_id:"1"});
  const codec = new ProtobufCodec(null);
  codec.encode = () => ({ok:true,value:new Uint8Array()});
  codec.decode = (_, bytes) => ({ok:true,value:[...bytes]});
  return new PublicApi({origin:"https://api.invalid",session,codec,timeoutMs:1000,maxResponseBytes,
    fetchRpc:async () => ({status,headers:new Headers({"Content-Type":contentType}),body:new ReadableStream({
      start(controller) { for (const chunk of chunks) controller.enqueue(Uint8Array.from(chunk)); controller.close(); },
    })})});
}

test("Rust API policies preserve normalized origins and owned identity", () => {
  assert.equal(httpsOrigin("https://API.invalid:443").value,"https://api.invalid");
  assert.equal(httpsOrigin("https://api.invalid/path").kind,"invalid_api_origin");
  const client=api(200,"application/x-protobuf",[]);
  assert.equal(client.prepare("GetArenaParty",{player_id:"2"}).kind,"identity_is_session_owned");
  assert.equal(client.prepare("Login",{}).kind,"authentication_origin_required");
});

test("Rust response buffering preserves limit and authentication errors", async () => {
  assert.deepEqual((await api(200,"application/x-protobuf",[[1],[2,3]]).call("GetArenaParty")).value,[1,2,3]);
  assert.equal((await api(200,"application/x-protobuf",[[1],[2,3]],2).call("GetArenaParty")).kind,"response_memory_budget_exceeded");
  const unauthorized=api(401,"text/html",[]);
  assert.equal((await unauthorized.call("GetArenaParty")).kind,"unauthenticated");
  assert.equal(unauthorized.session.connected,false);
});

test("Rust authorization validation consumes callback state before exchange", async () => {
  const session = new ApiSession();
  let saved = JSON.stringify({state:"state",verifier:"a".repeat(43),created_at:1000,
    client_origin:"https://client.invalid",public_api_origin:"https://api.invalid"});
  let cleaned = null;
  const flow = new AuthorizationFlow({session,origin:"https://api.invalid",async call(method, input) {
    assert.equal(saved, null);
    assert.equal(method,"ExchangeAuthorizationCode");
    assert.equal(input.authorization_code.length,32);
    return {ok:true,value:{access_token:"synthetic",player_id:"1"}};
  }}, {clientOrigin:"https://client.invalid",cryptoProvider:{},now:()=>1001,
    storage:{getItem:()=>saved,removeItem:()=>{saved=null;}},
    decodeAuthorizationCode:()=>new Uint8Array(32),replaceUrl:url=>{cleaned=url;}});
  assert.equal((await flow.consumeCallback("https://client.invalid/auth/callback/?code=code&state=state")).value,true);
  assert.equal(cleaned,"https://client.invalid/auth/callback/");
  assert.equal(flow.busy,false);
  assert.equal(session.connected,true);
});

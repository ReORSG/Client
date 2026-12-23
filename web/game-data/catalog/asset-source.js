import {assetPolicy,fail,ok} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";

export const CHARACTER_FALLBACK = "./assets/fallback_assets/character.png";
export const GAME_ASSETS_SOURCE_PATH = "game_assets_source.json";
export const GAME_ASSETS_MANIFEST_PATH = "game_assets_manifest.json";
export const DICTIONARY_DIGESTS_PATH = "asset_dictionary_sha256.json";

export function sameAssetSource(stored, expected) {
  return stored?.commit_sha === expected.commit_sha && stored?.release_tag === expected.release_tag;
}

export async function download(url, limit, {signal, onBytes} = {}) {
  if (new URL(url, location.origin).origin !== location.origin)
    return fail("Client と同じ配布元の URL が必要です。");
  const connectionFailure = error => {
    signal?.throwIfAborted();
    const failure = {...fail(error?.message ?? error), kind:"network"};
    return Object.defineProperty(failure, "exception", {value:error});
  };
  let response;
  try {
    response=await fetch(url,{credentials:"omit",redirect:"error",cache:"no-store",
      mode:"same-origin",signal,headers:{"X-ReORSG-Redownload":"1"}});
  } catch (error) {
    return connectionFailure(error);
  }
  if (!response.ok || !response.body)
    return response.status === 404
      ? {...fail("必要な配布ファイルが見つかりません。"), kind:"missing", httpStatus:response.status}
      : {...fail(`配布ファイルを取得できませんでした（HTTP ${response.status}）。`), kind:"network", httpStatus:response.status};
  if (new URL(response.url).origin !== location.origin) {
    await response.body.cancel();
    return fail("Client と同じ配布元からの応答が必要です。");
  }
  return readDownloadedBody(response.body, limit, onBytes, connectionFailure);
}

async function readDownloadedBody(body, limit, onBytes, connectionFailure) {
  const reader = body.getReader();
  const buffer = new (rustCore().ApiResponseBody)(limit);
  let received = 0;
  try {
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        return connectionFailure(error);
      }
      const {done, value} = chunk;
      if (done) return ok(buffer.take());
      if (!buffer.append(value)) {
        await reader.cancel();
        return fail("配布データの受信量が上限を超えました。");
      }
      received += value.length;
      onBytes?.(received);
    }
  } finally {
    reader.releaseLock();
    buffer.free();
  }
}
export function expectedManifest(source, signal) {
  const valid = assetPolicy("source", source);
  if (!valid.ok) return valid;
  const limit = assetPolicy("jsonByteLimit");
  return limit.ok ? download(new URL("/" + GAME_ASSETS_MANIFEST_PATH, location.origin), limit.value, {signal}) : limit;
}
export function clientDataUrl(path) {
  if(typeof path!=="string"||!path.startsWith("./assets/")||!rustCore().local_asset_path(path.slice(2)))
    throw new Error("Invalid Client data path");
  return new URL(path.slice(1),location.origin);
}

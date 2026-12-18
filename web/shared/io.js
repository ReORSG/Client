import {rustCore} from "./rust-core.js";
import {fixedBuildScope} from "./distribution-url.js";

const HTTP_MISSING_STATUSES = new Set([404, 410]);

export const ok = value => ({ok: true, value});
export const fail = error => ({ok: false, error: String(error)});
export async function boundary(work) {
  try {
    return ok(await work());
  } catch (error) {
    const failure = fail(error?.message ?? error);
    Object.defineProperty(failure, "exception", {value:error});
    if (error?.name === "QuotaExceededError") return Object.assign(failure, {kind:"storage_full"});
    if (typeof error?.supportCode === "string") failure.code = error.supportCode;
    if (typeof error?.reason === "string") failure.reason = error.reason;
    return failure;
  }
}
export async function digest(bytes) {
  const result = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const digits = "0123456789abcdef";
  let hex = "";
  // Each byte becomes two hex digits: high nibble first, then low nibble.
  for (const byte of result) hex += digits[byte >>> 4] + digits[byte & 0xf];
  return hex;
}
export function localPath(path) { return typeof path === "string" && rustCore().local_asset_path(path); }
export function assetPolicy(method, ...args) { return JSON.parse(rustCore().asset_policy(method, JSON.stringify(args))); }
export function assetPathKeys(paths) {
  const keys = assetPolicy("assetPathKeys", paths);
  if (!keys.ok) throw new Error(keys.error);
  return keys.value;
}
export async function readBoundedBody(response, limit, onBytes = () => {}, signal) {
  signal?.throwIfAborted();
  if (!response.body) return ok(new Uint8Array());
  const buffer = new (rustCore().ApiResponseBody)(Math.max(1, limit));
  const reader = response.body.getReader();
  const abortRead = () => {
    // A native Fetch body may already be errored by its own abort signal.
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal?.addEventListener("abort", abortRead, {once:true});
  let received = 0;
  let complete = false;
  try {
    while (true) {
      const {done, value} = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        complete = true;
        return ok(buffer.take());
      }
      if (value.byteLength > limit - received) {
        return {...fail("配布データの受信量が上限を超えました。"), diagnostic: "size_mismatch",
          actualSize:received + value.byteLength};
      }
      if (!buffer.append(value)) {
        throw Object.assign(new Error("配布データを受信するためのメモリを確保できませんでした。"),
          {reason:"response_buffer_allocation_failed"});
      }
      received += value.byteLength;
      onBytes(received);
      signal?.throwIfAborted();
    }
  } finally {
    signal?.removeEventListener("abort", abortRead);
    // A cloned response can wait for the other reader before settling cancellation.
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
    buffer.free();
  }
}
export async function fetchBytes(path, {
  networkOnly = false, updateManifest = false, updatePolicy = false, dictionaryRelease = false,
  updateRevision = null, limit = null, signal, onBytes, pendingResponse,
} = {}) {
  if (!localPath(path)) return fail("invalid distribution path");
  const root = fixedBuildScope();
  const url = root ? new URL(path, root).href : "./" + path;
  const response = await (pendingResponse ?? boundary(() => fetch(url, {cache: "no-store",
    mode: "same-origin", redirect: "error", signal,
    headers: updateManifest ? {"X-ReORSG-Update-Manifest":"1"}
      : updatePolicy ? {"X-ReORSG-Update-Policy":"1"}
      : dictionaryRelease ? {"X-ReORSG-Dictionary-Release":"1"}
      : updateRevision ? {"X-ReORSG-Update-Revision":updateRevision}
      : networkOnly ? {"X-ReORSG-Redownload":"1"} : {}})));
  if (!response.ok) return Object.assign(response, {kind:"network", path});
  if (updateManifest && response.value.headers.has("X-ReORSG-Manifest-SHA256")) {
    void response.value.body?.cancel().catch(() => {});
    return {...fail("更新確認にはネットワークから取得した配布目録が必要です。"),
      diagnostic:"legacy_service_worker_response", path};
  }
  const httpStatus = response.value.status;
  if (!response.value.ok) {
    void response.value.body?.cancel().catch(() => {});
    return {...fail("配布データを取得できません: " + path),
      kind:HTTP_MISSING_STATUSES.has(httpStatus) ? "missing" : "network", path, httpStatus};
  }
  const bytes = await boundary(() => limit === null
    ? response.value.arrayBuffer().then(bytes => {
      signal?.throwIfAborted();
      onBytes?.(bytes.byteLength);
      return ok(bytes);
    })
    : readBoundedBody(response.value, limit, onBytes, signal));
  return bytes.ok ? {...bytes.value, path, httpStatus} : Object.assign(bytes, {kind:"network", path, httpStatus});
}
export function isClientBuildTrial() {
  const address = globalThis.location?.href;
  return typeof address === "string" && new URL(address).searchParams.has("client_trial");
}

export function requireNormalClientStorage() {
  if (isClientBuildTrial()) throw new Error("試験起動中は保存データを変更できません。");
}

export async function opfsDirectory(parts, create = false) {
  if (create) requireNormalClientStorage();
  let directory = await navigator.storage.getDirectory();
  for (const part of parts) directory = await directory.getDirectoryHandle(part, {create});
  return directory;
}
export async function readOpfsFile(parts) {
  const directory = await opfsDirectory(parts.slice(0, -1));
  return readDirectoryFile(directory, parts.at(-1));
}
export async function readOpfsFileIfPresent(parts) {
  try {
    return await readOpfsFile(parts);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}
export async function readDirectoryFile(directory, name) {
  const handle = await directory.getFileHandle(name);
  return handle.getFile();
}
export async function readFileIfPresent(directory, name) {
  try {
    return await readDirectoryFile(directory, name);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}
export async function writeFile(directory, name, bytes, beforeCommit) {
  requireNormalClientStorage();
  const handle = await directory.getFileHandle(name, {create: true});
  const writer = await handle.createWritable();
  let checkingCommit = false;
  try {
    await writer.write(bytes);
    checkingCommit = true;
    beforeCommit?.();
    checkingCommit = false;
    await writer.close();
  } catch (error) {
    try {
      await writer.abort();
    } catch (abortError) {
      if (checkingCommit)
        throw Object.assign(new AggregateError([error, abortError], "書き込みの中断を確認できませんでした。"),
          {ioStopUnconfirmed:true});
      // A stream that failed during write or close may already be aborted.
    }
    throw error;
  }
}
export async function decodeAssetBytes(assets, file, useKind, signal, decode, dispose) {
  if (assets.decodeForUse) return assets.decodeForUse(file, useKind, signal, decode, dispose);
  return decode(await assets.bytes(file, {signal}));
}

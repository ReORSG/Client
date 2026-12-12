import {requireNormalClientStorage} from "../../../shared/io.js";
import {openPackageScratch} from "./package-stage.js";

const MAX_COMPRESSED_SIZE = 20 * 1024 * 1024;
const CHUNK_SIZE = 1024 * 1024;

function transferFailure(stage, message, extra = {}) {
  return Object.assign(new Error(message), {stage, ...extra});
}

async function streamPackage(response, handle, expectedSize, signal, onBytes) {
  if (!response.ok || !response.body)
    throw transferFailure("fetch_package", "ZIP ファイルを取得できませんでした。", {httpStatus:response.status});
  const reader = response.body.getReader();
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal?.addEventListener("abort", abort, {once:true});
  let writer;
  let received = 0;
  try {
    writer = await handle.createWritable();
    while (true) {
      signal?.throwIfAborted();
      const {value, done} = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > expectedSize)
        throw transferFailure("verify_package_size", "ZIP の受信サイズが目録を超えました。", {actualSize:received});
      for (let offset = 0; offset < value.length; offset += CHUNK_SIZE) {
        signal?.throwIfAborted();
        await writer.write(value.slice(offset, offset + CHUNK_SIZE));
      }
      onBytes(received);
    }
    signal?.throwIfAborted();
    if (received !== expectedSize)
      throw transferFailure("verify_package_size", "ZIP の受信サイズが目録と一致しません。", {actualSize:received});
    await writer.close();
    writer = null;
  } catch (error) {
    const cleanup = await Promise.allSettled([reader.cancel(), writer?.abort()]);
    const failures = cleanup.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length)
      throw new AggregateError([error, ...failures], error.message);
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

function runPackageWorker(stageName, descriptor, files, signal, onProgress, workerUrl) {
  signal?.throwIfAborted();
  const worker = new Worker(workerUrl ?? new URL("./package-worker.js", import.meta.url), {type:"module"});
  const cancel = () => worker.postMessage({type:"cancel"});
  return new Promise((resolve, reject) => {
    worker.onmessage = ({data}) => {
      if (data.type === "progress") {
        onProgress(data);
        return;
      }
      if (data.type === "complete") resolve();
      if (data.type === "failed") reject(data.cancelled && signal?.aborted ? signal.reason :
        transferFailure(data.stage, data.error, {path:data.path}));
    };
    worker.onerror = () => reject(transferFailure("start_package_worker", "ZIP 展開 Worker を実行できませんでした。"));
    worker.onmessageerror = () => reject(transferFailure("start_package_worker", "ZIP 展開 Worker の応答を読み取れませんでした。"));
    signal?.addEventListener("abort", cancel, {once:true});
    try {
      worker.postMessage({type:"extract", stageName, descriptor, files});
    } catch (cause) {
      reject(transferFailure("send_package_worker", "ZIP 展開 Worker に展開情報を渡せませんでした。", {cause}));
    }
  }).finally(() => {
    signal?.removeEventListener("abort", cancel);
    worker.terminate();
  });
}

// The caller owns the candidate lock and provides its private scratch directory.
export async function useVerifiedPackage({
  response, descriptor, files, signal, workerUrl, onBytes = () => {}, onProgress = () => {},
}, useFiles) {
  requireNormalClientStorage();
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(descriptor.size_bytes) || descriptor.size_bytes < 1 ||
      descriptor.size_bytes > MAX_COMPRESSED_SIZE)
    throw transferFailure("verify_package_size", "ZIP の目録サイズが上限を超えました。");
  if (typeof navigator.storage?.estimate === "function") {
    const {usage, quota} = await navigator.storage.estimate();
    // Old and committed data are already counted in usage. During staging, the
    // compressed ZIP, the expanded files and a copy to the candidate can coexist.
    const needed = descriptor.size_bytes + 2 * descriptor.uncompressed_size_bytes;
    if (Number.isFinite(quota) && Number.isFinite(usage) && needed > quota - usage)
      throw Object.assign(new Error("ZIP を展開するための端末の空き容量が不足しています。"),
        {name:"QuotaExceededError", stage:"reserve_package_storage"});
  }
  const name = crypto.randomUUID();
  const scratch = await openPackageScratch(true);
  const stage = await scratch.getDirectoryHandle(name, {create:true});
  let transferError;
  try {
    const handle = await stage.getFileHandle("archive.zip", {create:true});
    await streamPackage(await response(), handle, descriptor.size_bytes, signal, onBytes);
    await runPackageWorker(name, descriptor, files, signal, onProgress, workerUrl);
    const destination = await stage.getDirectoryHandle("expanded");
    await stage.removeEntry("archive.zip");
    signal?.throwIfAborted();
    return await useFiles(destination);
  } catch (error) {
    transferError = error;
    throw error;
  } finally {
    try {
      await scratch.removeEntry(name, {recursive:true});
    } catch (error) {
      if (transferError) throw new AggregateError([transferError, error], transferError.message);
      throw transferFailure("cleanup_package", "ZIP の一時領域を削除できませんでした。", {cause:error});
    }
  }
}

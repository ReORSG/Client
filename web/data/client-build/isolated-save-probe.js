const SAVE_PROBE_TIMEOUT_MS = 10_000;

export async function runIsolatedSaveProbe(url, input, {signal, timeout = SAVE_PROBE_TIMEOUT_MS} = {}) {
  signal?.throwIfAborted();
  const frame = document.createElement("iframe");
  frame.hidden = true;
  // Sandboxing the navigation itself bypasses the Service Worker in Chromium.
  // The probe response supplies CSP sandbox before its script runs.
  frame.src = url;
  const channel = new MessageChannel();
  let finish;
  let abort;
  function deliver(event) {
    if (event.source !== frame.contentWindow || event.origin !== "null" || event.data?.type !== "isolated-save-probe-ready") return;
    window.removeEventListener("message", deliver);
    if (timeout === null) clearTimeout(timer);
    try {
      frame.contentWindow?.postMessage(input, "*", [channel.port2, input.wasm, input.moduleBytes]);
    } catch {
      channel.port2.close();
      finish({ok:false, diagnostic:"save_probe_message_failed"});
    } finally {
      // The isolated frame owns the copied catalog once the message has been sent.
      input.files = null;
      input.saved = null;
      input = null;
    }
  }
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      finish = resolve;
      timer = setTimeout(() => resolve({ok:false, diagnostic:"save_probe_timeout"}), timeout ?? SAVE_PROBE_TIMEOUT_MS);
      abort = () => reject(signal.reason);
      signal?.addEventListener("abort", abort, {once:true});
      channel.port1.onmessage = event => resolve(event.data);
      channel.port1.onmessageerror = () => resolve({ok:false, diagnostic:"save_probe_message_failed"});
      window.addEventListener("message", deliver);
      frame.addEventListener("error", () => resolve({ok:false, diagnostic:"save_probe_frame_failed"}), {once:true});
      document.body.append(frame);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    window.removeEventListener("message", deliver);
    channel.port1.close();
    if (input !== null) channel.port2.close();
    frame.remove();
  }
}

const SAVE_PROBE_TIMEOUT_MS = 10_000;

export async function runIsolatedSaveProbe(url, input) {
  const frame = document.createElement("iframe");
  frame.hidden = true;
  // Sandboxing the navigation itself bypasses the Service Worker in Chromium.
  // The probe response supplies CSP sandbox before its script runs.
  frame.src = url;
  const channel = new MessageChannel();
  let finish;
  function deliver(event) {
    if (event.source !== frame.contentWindow || event.origin !== "null" || event.data?.type !== "isolated-save-probe-ready") return;
    window.removeEventListener("message", deliver);
    try {
      frame.contentWindow?.postMessage(input, "*", [channel.port2, input.wasm, input.moduleBytes]);
    } catch {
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
    return await new Promise(resolve => {
      finish = resolve;
      timer = setTimeout(() => resolve({ok:false, diagnostic:"save_probe_timeout"}), SAVE_PROBE_TIMEOUT_MS);
      channel.port1.onmessage = event => resolve(event.data);
      window.addEventListener("message", deliver);
      frame.addEventListener("error", () => resolve({ok:false, diagnostic:"save_probe_frame_failed"}), {once:true});
      document.body.append(frame);
    });
  } finally {
    clearTimeout(timer);
    window.removeEventListener("message", deliver);
    channel.port1.close();
    frame.remove();
  }
}

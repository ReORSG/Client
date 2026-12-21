import {installErrorLogExport} from "./error-log-export.js";
import {createErrorEvent} from "./error-log-event.js";
import {appendLogLine, clearLogFile, initializeLogFile, snapshotLog} from "./error-log-storage.js";

const queueLimit = 64;
const recorded = new WeakSet();
let pending = Promise.resolve();
let queued = 0;
let dropped = 0;
let unavailable = false;
let started = false;

function notify() {
  const state = [
    unavailable ? "エラーログの保存先を利用できませんでした。" : "",
    dropped ? `記録できなかったエラー：${dropped} 件` : "",
  ].filter(Boolean).join(" ");
  globalThis.document?.querySelectorAll?.("[data-error-log-status]").forEach(output => {
    output.textContent = state;
  });
  return state;
}

let activeClientIdentity = null;

export function setErrorLogClientIdentity(identity) {
  activeClientIdentity = identity;
}

export function reportError(code, {
  component = "client", operation = "report", detail, exception, occurrence,
} = {}) {
  if (!started || exception?.name === "AbortError") return;
  if (occurrence && typeof occurrence === "object") {
    if (recorded.has(occurrence)) return;
    recorded.add(occurrence);
  }
  if (queued >= queueLimit) {
    dropped++;
    notify();
    return;
  }
  let line;
  try {
    const event = createErrorEvent(code, {component, operation, detail, exception,
      document:globalThis.document, origin:globalThis.location?.origin, activeClientIdentity});
    line = JSON.stringify(event) + "\n";
  } catch {
    dropped++;
    notify();
    return;
  }
  queued++;
  pending = pending.then(async () => {
    try {
      await appendLogLine(line);
      unavailable = false;
      return true;
    } catch {
      unavailable = true;
      dropped++;
      return false;
    } finally {
      queued--;
      notify();
    }
  });
  return pending;
}

export function startErrorLog() {
  if (started) return;
  started = true;
  pending = initializeLogFile().catch(() => {
    unavailable = true;
    notify();
  });
  globalThis.addEventListener("error", event => {
    reportError(event.error ? undefined : "RESOURCE_LOAD_FAILED", {
      component:"browser", operation:"uncaught_error", exception:event.error, occurrence:event.error,
    });
  }, true);
  globalThis.addEventListener("unhandledrejection", event => {
    reportError(undefined, {
      component:"browser", operation:"unhandled_rejection", exception:event.reason, occurrence:event.reason,
    });
  });
  document.querySelectorAll("[data-error-log-download]").forEach(button => {
    installErrorLogExport(button, {
      snapshot:async () => {
        await pending;
        return snapshotLog();
      },
      clear:() => {
        const operation = pending.then(clearLogFile);
        pending = operation.then(() => {
          unavailable = false;
          dropped = 0;
          notify();
        }, () => { unavailable = true; notify(); });
        return operation;
      },
      onError:exception => reportError("ERROR_LOG_EXPORT_FAILED", {
        component:"error_log", operation:"export", exception,
      }),
    });
  });
}

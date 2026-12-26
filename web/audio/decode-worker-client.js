import {reportError} from "../shared/error-log.js";

const WORKER_TIMEOUT = 120000;

export class HcaWorker {
  constructor() {
    this.worker = new Worker(new URL("./hca-worker.js", import.meta.url), {type: "module"});
    this.pending = new Map();
    this.serial = 0;
    this.worker.onmessage = event => this.#receive(event.data);
    this.worker.onerror = () => this.workerFailure("HCA_WORKER_FAILED", "HCA worker failed");
    this.worker.onmessageerror = () =>
      this.workerFailure("HCA_WORKER_MESSAGE_INVALID", "Invalid HCA worker message");
  }

  #receive({id, ok, value, error, code}) {
    const request = this.pending.get(id);
    if (!request) return;
    clearTimeout(request.timer);
    request.detachAbort();
    this.pending.delete(id);
    if (ok) request.resolve(value);
    else request.reject(Object.assign(new Error(error), {supportCode: code}));
  }

  workerFailure(code, message) {
    if (this.closed) return;
    const exception = new Error(message);
    reportError(code, {component: "hca_worker", operation: "decode", exception, occurrence: exception});
    this.close(exception);
  }

  request(type, fields = {}, transfer = [], signal) {
    if (signal?.aborted) {
      this.close(signal.reason);
      return Promise.reject(signal.reason);
    }
    if (this.closed) return Promise.reject(new Error("HCA worker closed"));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.workerFailure("HCA_WORKER_TIMEOUT", "HCA worker timeout"), WORKER_TIMEOUT);
      const abort = () => this.close(signal.reason);
      const detachAbort = () => signal?.removeEventListener("abort", abort);
      this.pending.set(id, {resolve, reject, timer, detachAbort});
      signal?.addEventListener("abort", abort, {once:true});
      try { this.worker.postMessage({id, type, ...fields}, transfer); }
      catch (error) { this.close(error); }
    });
  }

  close(error = new Error("Audio request cancelled")) {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.detachAbort();
      request.reject(error);
    }
    this.pending.clear();
  }
}

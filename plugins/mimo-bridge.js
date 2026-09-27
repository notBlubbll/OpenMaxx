// mimo-bridge.js — shared, side-effect-free in-process plugin bridge.
//
// tinyproxy and mimocode import this exact module and therefore
// share the same handler registry. Import binds no server, pipe, timer, or
// listener.
// The callback contract is deliberately streaming/backpressure-aware:
//   onHeaders(status, headers) -> void|Promise
//   onChunk(Buffer|string)     -> void|Promise (resolve after res drain)
//   onEnd()                    -> void|Promise
//   onAbort(reason)            -> void|Promise (cancels upstream fetch)
//
// A generation may legitimately run for many minutes. The default invoke
// bound is therefore 30 minutes, not the old fixed 30 seconds. Timeout invokes
// onAbort before rejecting, so a timed-out handler also cancels its fetch.

import { randomBytes } from "node:crypto";

export const DEFAULT_INVOKE_TIMEOUT_MS = 30 * 60 * 1000;
export const MIMO_CHANNEL = "mimocode";
export const MUSE_CHANNEL = "muse";

// OpenCode's loader can evaluate the same ESM file through more than one
// plugin entry URL. Keep the registry on a process-global symbol as a
// defensive singleton so all in-process entrypoints still meet.
const stateKey = Symbol.for("opencode.mimo-bridge.state");
const state = globalThis[stateKey] || (globalThis[stateKey] = { handlers: new Map() });
const handlers = state.handlers;
const makeId = () => randomBytes(16).toString("hex");

const makeError = (message, code) => {
  const err = new Error(message);
  err.code = code;
  return err;
};

// Shape-tolerant accessors: a registry entry is either a bare function (stored
// by an older loaded copy of this bridge) or an object { handler, owns }.
const entryHandler = (entry) =>
  typeof entry === "function" ? entry : entry && typeof entry.handler === "function" ? entry.handler : null;
const entryOwns = (entry) =>
  entry && typeof entry !== "function" && typeof entry.owns === "function" ? entry.owns : null;

export function register(channel, handler, owns) {
  if (typeof channel !== "string" || channel.length === 0) {
    throw new Error("mimo-bridge: register requires a non-empty channel");
  }
  if (typeof handler !== "function") {
    throw new Error("mimo-bridge: register requires a function");
  }
  const entry = { handler, owns: typeof owns === "function" ? owns : null };
  handlers.set(channel, entry);
  return () => {
    if (handlers.get(channel) === entry) handlers.delete(channel);
  };
}

export function isReady(channel) {
  return typeof entryHandler(handlers.get(channel)) === "function";
}

export function status() {
  return Object.fromEntries([...handlers.keys()].map((channel) => [channel, true]));
}

const invokeOptions = (value) => {
  if (typeof value === "number") return { timeoutMs: value };
  return value && typeof value === "object" ? value : {};
};

export function invoke(channel, payload, optionsOrTimeout = {}) {
  const options = invokeOptions(optionsOrTimeout);
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_INVOKE_TIMEOUT_MS;
  const handler = entryHandler(handlers.get(channel));
  if (typeof handler !== "function") {
    return Promise.reject(makeError("mimo-bridge: no handler for channel " + channel, "ENOHANDLER"));
  }

  const bridgeController = new AbortController();
  const callerSignal = payload && payload.signal;
  const invokeSignal = callerSignal && typeof AbortSignal.any === "function"
    ? AbortSignal.any([callerSignal, bridgeController.signal])
    : bridgeController.signal;
  const invokePayload = payload && typeof payload === "object" ? { ...payload, signal: invokeSignal } : payload;
  const envelope = { v: 1, id: makeId(), channel, payload: invokePayload };
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const abort = (err) => {
      try { bridgeController.abort(err); } catch {}
      try {
        const internal = invokePayload && invokePayload.cancel;
        if (typeof internal === "function") Promise.resolve(internal(err)).catch(() => {});
      } catch {}
      try {
        const cb = invokePayload && invokePayload.onAbort;
        if (typeof cb === "function") Promise.resolve(cb(err)).catch(() => {});
      } catch {}
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { options.signal && options.signal.removeEventListener("abort", onSignalAbort); } catch {}
      fn(value);
    };
    const onSignalAbort = () => {
      const err = makeError("mimo-bridge: invoke aborted", "EABORTED");
      abort(err);
      finish(reject, err);
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        const err = makeError("mimo-bridge: invoke timed out after " + timeoutMs + "ms", "ETIMEDOUT");
        abort(err);
        finish(reject, err);
      }, timeoutMs);
      if (timer && typeof timer.unref === "function") timer.unref();
    }
    // Idle timeout: reset the single invoke timer on every caller-facing chunk
    // so a long-but-healthy stream is not killed by the total-duration cap.
    if (invokePayload && typeof invokePayload === "object" && typeof invokePayload.onChunk === "function") {
      const callerOnChunk = invokePayload.onChunk;
      invokePayload.onChunk = function (...chunkArgs) {
        if (!settled && Number.isFinite(timeoutMs) && timeoutMs > 0) {
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => {
            const err = makeError("mimo-bridge: invoke timed out after " + timeoutMs + "ms", "ETIMEDOUT");
            abort(err);
            finish(reject, err);
          }, timeoutMs);
          if (timer && typeof timer.unref === "function") timer.unref();
        }
        return callerOnChunk.apply(this, chunkArgs);
      };
    }
    try { options.signal && options.signal.addEventListener("abort", onSignalAbort, { once: true }); } catch {}
    if (options.signal && options.signal.aborted) onSignalAbort();

    Promise.resolve()
      .then(() => handler(envelope.payload, { envelope }))
      .then((result) => finish(resolve, result))
      .catch((err) => finish(reject, err));
  });
}

// This classifier exists in the bridge (not tinyproxy) so an unavailable target
// handler can be a controlled 503 while unrelated requests still fail open.
const MIMO_MODELS = new Set(["mimo-v2.6-flash", "mimo-v2.6-flash-free"]);
export function normalizeMimoModel(model) {
  if (typeof model !== "string") return "";
  return model.trim().replace(/^(?:xiaomi|mimocode|tinyproxy)\//i, "");
}
export function isMimoPayload(payload) {
  let model = payload && typeof payload.model === "string" ? payload.model : "";
  if (!model && payload && typeof payload.raw === "string") {
    try { const body = JSON.parse(payload.raw); model = body && body.model; } catch {}
  }
  return MIMO_MODELS.has(normalizeMimoModel(model));
}

const MUSE_MODELS = new Set([
  "muse-spark-1.2-contributor",
  "muse-spark-1.2-contributor-free",
  "muse-spark-1.3-contributor",
  "muse-spark-1.3-contributor-free",
]);
export function normalizeMuseModel(model) {
  if (typeof model !== "string") return "";
  return model.trim().replace(/^(?:meta|muse|tinyproxy)\//i, "");
}
export function isMusePayload(payload) {
  let model = payload && typeof payload.model === "string" ? payload.model : "";
  if (!model && payload && typeof payload.raw === "string") {
    try { const body = JSON.parse(payload.raw); model = body && body.model; } catch {}
  }
  return MUSE_MODELS.has(normalizeMuseModel(model));
}

export function isTargetPayload(payload) {
  return isMimoPayload(payload) || isMusePayload(payload);
}

async function respondControlled(payload, status, code, message) {
  const headers = { "content-type": "application/json; charset=utf-8" };
  const body = JSON.stringify({ error: { code, message } }) + "\n";
  if (payload && typeof payload.onHeaders === "function") await payload.onHeaders(status, headers);
  if (payload && typeof payload.onChunk === "function") await payload.onChunk(Buffer.from(body));
  if (payload && typeof payload.onEnd === "function") await payload.onEnd();
  return { handled: true, status, headers, body };
}

export async function dispatch(channel, payload, optionsOrTimeout = {}) {
  let active = true;
  const wrapped = payload && typeof payload === "object" ? { ...payload } : {};
  for (const name of ["onHeaders", "onChunk", "onEnd"]) {
    if (typeof wrapped[name] !== "function") continue;
    wrapped[name] = async (...args) => {
      if (!active) throw makeError("mimo-bridge: dispatch no longer active", "EABORTED");
      return payload[name](...args);
    };
  }
  try {
    return await invoke(channel, wrapped, optionsOrTimeout);
  } catch (err) {
    if (!isTargetPayload(payload)) return { handled: false };
    active = false;
    const target = isMimoPayload(payload) ? "mimocode" : "muse";
    if (err && err.code === "ENOHANDLER") {
      try { return await respondControlled(payload, 503, target + "_unavailable", target + " handler is unavailable"); }
      catch { return { handled: true, status: 503 }; }
    }
    if (err && (err.code === "EABORTED" || err.code === "ETIMEDOUT" || err.name === "AbortError")) {
      try { return await respondControlled(payload, 502, target + "_generation_timeout", target + " generation was cancelled"); }
      catch { return { handled: true, status: 502 }; }
    }
    try { return await respondControlled(payload, 502, target + "_bridge_error", target + " handler failed"); }
    catch { return { handled: true, status: 502 }; }
  } finally {
    active = false;
  }
}

// dispatchAll iterates registered channels in insertion order ([...handlers])
// and fails open with { handled: false } when no registered owner claims it.
// Known target channels are also considered when their plugin is not loaded:
// an unavailable Mimo/Muse target must not silently escape to an unrelated relay.
export async function dispatchAll(payload, optionsOrTimeout = {}) {
  const known = [MIMO_CHANNEL, MUSE_CHANNEL];
  const channels = [...new Set([...handlers.keys(), ...known])];
  for (const channel of channels) {
    const entry = handlers.get(channel);
    const handler = entryHandler(entry);
    const owns = entryOwns(entry) || (channel === MIMO_CHANNEL
      ? isMimoPayload
      : channel === MUSE_CHANNEL
        ? isMusePayload
        : null);
    if (typeof owns !== "function") continue;
    let claims = false;
    try { claims = Boolean(owns(payload)); } catch { claims = false; }
    if (!claims) continue;
    if (typeof handler !== "function") {
      try {
        const code = channel === MIMO_CHANNEL
          ? "mimocode_unavailable"
          : "muse_unavailable";
        return await respondControlled(payload, 503, code, channel + " handler is unavailable");
      } catch {
        return { handled: true, status: 503 };
      }
    }
    try {
      const result = await dispatch(channel, payload, optionsOrTimeout);
      if (result && result.handled === true) return result;
    } catch {}
  }
  return { handled: false };
}

export const mimoBridge = {
  DEFAULT_INVOKE_TIMEOUT_MS,
  MIMO_CHANNEL,
  MUSE_CHANNEL,
  register,
  invoke,
  dispatch,
  dispatchAll,
  isReady,
  status,
  isMimoPayload,
  normalizeMimoModel,
  isMusePayload,
  normalizeMuseModel,
  isTargetPayload,
};

export default {
  id: "mimo-bridge",
  setup() {},
};

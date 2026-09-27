// agnes-bridge.js — Agnes routing policy for tinyproxy.
// tinyproxy remains the only HTTP listener. This module owns Agnes model
// recognition and route metadata; transport, backpressure, and cancellation
// stay in tinyproxy's shared forwarder.

const AGNES_MODELS = new Set([
  "agnes-3.0-flash",
  "agnes-2.0-flash",
  "agnes-2.5-flash",
  "agnes-2.5-pro",
  "agnes-2.5-pro-alpha",
  "agnes-2.5-pro-beta",
  "agnes-image-2.5",
  "agnes-image-2.0-flash",
  "agnes-video-2.5",
  "agnes-video-2.5-flash",
  "agnes-video-v2.0",
]);

function normalize(value) {
  return typeof value === "string" ? value.trim().replace(/^(?:tinyproxy|agnes)\//i, "") : "";
}

export function ownsModel(value) {
  const model = normalize(value);
  return AGNES_MODELS.has(model) || model.toLowerCase().startsWith("agnes");
}

export function resolveRoute(value) {
  const model = normalize(value);
  if (!ownsModel(model)) return null;
  return {
    bridge: "agnes",
    provider: { base: "https://apihub.agnes-ai.com/v1", stripPrefix: false },
    upstreamModel: model,
  };
}

const keyPools = new Map();
const KEY_COOLDOWN_MS = 30_000;

export function keyPoolFor(id, keys) {
  const normalized = Array.isArray(keys) ? keys.map(String).filter(Boolean) : [];
  const signature = normalized.join("|");
  let pool = keyPools.get(id);
  if (!pool || pool.signature !== signature) {
    pool = { signature, keys: normalized, index: 0, cooldowns: normalized.map(() => 0) };
    keyPools.set(id, pool);
  }
  return pool;
}

export function pickKey(pool, now = Date.now()) {
  if (!pool || !pool.keys.length) return -1;
  for (let offset = 0; offset < pool.keys.length; offset++) {
    const index = (pool.index + offset) % pool.keys.length;
    if ((pool.cooldowns[index] || 0) <= now) {
      pool.index = index;
      return index;
    }
  }
  pool.index = (pool.index + 1) % pool.keys.length;
  return pool.index;
}

export function coolKey(pool, index) {
  if (pool && Number.isInteger(index) && pool.cooldowns[index] != null) {
    pool.cooldowns[index] = Date.now() + KEY_COOLDOWN_MS;
  }
}

export const agnesBridge = {
  id: "agnes",
  ownsModel,
  resolveRoute,
  keyPoolFor,
  pickKey,
  coolKey,
};

// zen-bridge.js — free/GO routing policy for tinyproxy.
// The legacy Muse Spark and Mimo handlers are kept as implementation details
// behind this single Zen-facing bridge. tinyproxy is the only caller.

import { handleMimo, isMimoModel } from "./mimocode/index.js";
import { handleMuse, isMuseModel } from "./muse/index.js";

const ZEN_MODELS = new Set([
  "mimo-v2.6-flash",
  "mimo-v2.6-flash-free",
  "muse-spark-1.2-contributor",
  "muse-spark-1.2-contributor-free",
  "muse-spark-1.3-contributor",
  "muse-spark-1.3-contributor-free",
  "mimo-2.6-flash",
  "muse-spark-1.2",
  "muse-spark-1.3",
]);

function normalize(value) {
  return typeof value === "string" ? value.trim().replace(/^(?:meta|muse|mimocode|tinyproxy|xiaomi)\//i, "") : "";
}

export function ownsModel(value) {
  const model = normalize(value);
  return ZEN_MODELS.has(model) || isMimoModel(model) || isMuseModel(model);
}

export async function handle(payload = {}) {
  const model = normalize(payload.model || (() => {
    try { return JSON.parse(payload.raw || "{}").model; } catch { return ""; }
  })());
  const headers = payload.inHeaders && typeof payload.inHeaders === "object" ? payload.inHeaders : {};
  const headerKeys = Object.entries(headers)
    .filter(([key]) => /^x-tinyproxy-key-ocgo-\d+$/i.test(key))
    .sort(([a], [b]) => Number(a.match(/\d+$/)?.[0] || 0) - Number(b.match(/\d+$/)?.[0] || 0))
    .map(([, value]) => String(value || ""))
    .filter(Boolean);
  const keys = Array.isArray(payload.keys) && payload.keys.length ? payload.keys : headerKeys;
  if (isMimoModel(model)) return handleMimo({ ...payload, model, keys });
  if (isMuseModel(model)) return handleMuse({ ...payload, model, keys });
  return { handled: false };
}

export const zenBridge = {
  id: "zen",
  ownsModel,
  handle,
};

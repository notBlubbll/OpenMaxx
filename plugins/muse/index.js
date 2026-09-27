// musecode — dedicated Muse Spark proxy handler.
//
// This plugin owns every Muse-specific decision: recognition, free->GO policy,
// Responses/chat translation, the 131072 ceiling, request identity, and the
// tool-call SSE adapter. It binds no server and opens no port. tinyproxy calls
// it through the callback-based shared mimo-bridge module.

import { createHash, randomBytes } from "node:crypto";

export const MUSE_MODEL = "muse-spark-1.3-contributor";
export const MUSE_CANONICAL_MODEL = "meta/muse-spark-1.3-contributor";
export const MUSE_FREE_MODEL = "muse-spark-1.3-contributor-free";
export const MUSE_MODEL_12 = "muse-spark-1.2-contributor";
export const MUSE_CANONICAL_MODEL_12 = "meta/muse-spark-1.2-contributor";
export const MUSE_FREE_MODEL_12 = "muse-spark-1.2-contributor-free";
export const MUSE_CEILING = 131072;
export const MUSE_FALLBACK_SESSION = "ses_musecode-relay";

const IDENTITY_MAX_LENGTH = 512;
const CORRELATION_MAX_LENGTH = 200;
const STREAM_IDLE_MS = 5 * 60 * 1000;
const FIRST_EVENT_TIMEOUT_MS = 60 * 1000;
const INITIAL_BUFFER_LIMIT = 256 * 1024;
const KEY_COOLDOWN_MS = 60 * 1000;
const DEFAULT_GENERATION_TIMEOUT_MS = 30 * 60 * 1000;
const IDENTITY_FIELDS = ["reasoning", "reasoning_effort", "thinking", "encrypted_reasoning", "reasoning_content"];
const REASONING_TYPES = new Set(["reasoning", "encrypted_reasoning", "thinking", "redacted_thinking", "reasoning_summary"]);

function configuredTimeoutMs() {
  const n = Number(process.env.MUSECODE_GENERATION_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 60 * 1000 ? Math.min(n, 2 * 60 * 60 * 1000) : DEFAULT_GENERATION_TIMEOUT_MS;
}

function baseUrl(envName, fallback) {
  const value = typeof process.env[envName] === "string" ? process.env[envName].trim() : "";
  return (value || fallback).replace(/\/+$/, "");
}
function freeResponsesUrl() { return baseUrl("MUSECODE_FREE_BASE_URL", "https://opencode.ai") + "/zen/v1/responses"; }
function freeChatUrl() { return baseUrl("MUSECODE_FREE_BASE_URL", "https://opencode.ai") + "/zen/v1/chat/completions"; }
function goResponsesUrl() { return baseUrl("MUSECODE_GO_BASE_URL", "https://opencode.ai") + "/zen/go/v1/responses"; }

export function normalizeMuseModel(model) {
  if (typeof model !== "string") return "";
  return model.trim().replace(/^(?:meta|muse|musecode|tinyproxy)\//i, "");
}
function isMuse12(model) {
  const normalized = normalizeMuseModel(model);
  return normalized === MUSE_MODEL_12 || normalized === MUSE_FREE_MODEL_12;
}
export function isMuseModel(model) {
  const normalized = normalizeMuseModel(model);
  return normalized === MUSE_MODEL || normalized === MUSE_FREE_MODEL || isMuse12(normalized);
}
export function freeMuseModel(model) {
  const normalized = normalizeMuseModel(model);
  return isMuse12(normalized) ? MUSE_FREE_MODEL_12 : MUSE_FREE_MODEL;
}
export function goMuseModel(model) {
  const normalized = normalizeMuseModel(model);
  return isMuse12(normalized) ? MUSE_MODEL_12 : MUSE_MODEL;
}
export function canonicalMuseModel(model) {
  const normalized = normalizeMuseModel(model);
  return isMuse12(normalized) ? MUSE_CANONICAL_MODEL_12 : MUSE_CANONICAL_MODEL;
}
export function isFreeTierErrorText(value) {
  try { return /FreeTierError/i.test(String(value || "")); } catch { return false; }
}

function firstHeader(headers, name) {
  if (!headers || typeof headers !== "object") return undefined;
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return undefined;
}
function validIdentity(value) {
  return typeof value === "string"
    && value.trim().length > 0
    && !/[\x00-\x1f\x7f]/.test(value)
    && value.length <= IDENTITY_MAX_LENGTH;
}
function validCorrelation(value) {
  return typeof value === "string"
    && value.length > 0
    && value.length <= CORRELATION_MAX_LENGTH
    && /^[A-Za-z0-9._:@+/=-]+$/.test(value);
}

export function buildUpstreamHeaders(incoming, key) {
  // Allowlist construction is intentional: arbitrary client headers and every
  // x-tinyproxy-* vault/routing header are absent by construction. A missing or
  // placeholder credential is rejected locally instead of being sent upstream.
  if (!usableApiKey(key)) throw new Error("musecode: no usable upstream API key");
  const headers = {
    "content-type": "application/json",
    "accept-encoding": "identity",
    authorization: "Bearer " + key.trim(),
  };
  const request = firstHeader(incoming, "x-opencode-request");
  headers["x-opencode-request"] = validIdentity(request) ? request : "req_" + randomBytes(16).toString("hex");

  let session = firstHeader(incoming, "x-opencode-session");
  if (!validIdentity(session)) {
    const affinity = firstHeader(incoming, "x-session-affinity");
    const sessionId = firstHeader(incoming, "x-session-id");
    session = validIdentity(affinity) ? affinity : (validIdentity(sessionId) ? sessionId : MUSE_FALLBACK_SESSION);
  }
  headers["x-opencode-session"] = session;

  const requestId = firstHeader(incoming, "x-request-id");
  if (validCorrelation(requestId)) headers["x-request-id"] = requestId;
  const traceparent = firstHeader(incoming, "traceparent");
  if (validCorrelation(traceparent)) headers.traceparent = traceparent;
  return headers;
}

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade",
  // fetch has already decoded/dechunked these; forwarding stale values corrupts
  // the callback response written to the original HTTP/1.1 client.
  "content-encoding", "content-length",
]);
export function preserveUpstreamResponseHeaders(upstream) {
  const out = {};
  if (!upstream || typeof upstream.forEach !== "function") return out;
  const connectionTokens = new Set();
  try {
    const value = typeof upstream.get === "function" ? upstream.get("connection") : null;
    if (typeof value === "string") for (const token of value.split(",")) {
      const normalized = token.trim().toLowerCase();
      if (normalized) connectionTokens.add(normalized);
    }
  } catch {}
  upstream.forEach((value, name) => {
    const lower = String(name || "").toLowerCase();
    if (!lower || HOP_BY_HOP.has(lower) || connectionTokens.has(lower)) return;
    out[lower] = String(value);
  });
  return out;
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if ((part.type === "input_text" || part.type === "output_text" || part.type === "text") && typeof part.text === "string") {
      parts.push(part.text);
    }
  }
  return parts.join("");
}
function chatContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const type = String(part.type || "").toLowerCase();
    if ((type === "input_text" || type === "output_text" || type === "text") && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
    } else if (type === "input_image" || type === "image_url" || type === "image") {
      const image = part.image_url && typeof part.image_url === "object" ? part.image_url : part;
      const imageUrl = typeof part.image_url === "string" ? part.image_url : image.url;
      if (typeof imageUrl === "string" && imageUrl.length) {
        const mapped = { type: "image_url", image_url: { url: imageUrl } };
        if (typeof image.detail === "string") mapped.image_url.detail = image.detail;
        parts.push(mapped);
      }
    }
  }
  return parts;
}
function stringOrJson(value) {
  return typeof value === "string" ? value : JSON.stringify(value ?? "");
}

export function responsesToChat(body, model = MUSE_MODEL) {
  const source = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const out = { model: normalizeMuseModel(model) || MUSE_MODEL, messages: [] };
  const instructions = typeof source.instructions === "string"
    ? source.instructions
    : messageText(source.instructions);
  if (instructions) out.messages.push({ role: "system", content: instructions });

  if (typeof source.input === "string") {
    out.messages.push({ role: "user", content: source.input });
  } else if (Array.isArray(source.input)) {
    for (const item of source.input) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "function_call") {
        const call = {
          id: item.call_id || item.id || "call_musecode",
          type: "function",
          function: { name: item.name || "", arguments: stringOrJson(item.arguments) },
        };
        const previous = out.messages[out.messages.length - 1];
        if (previous && previous.role === "assistant" && Array.isArray(previous.tool_calls)) previous.tool_calls.push(call);
        else out.messages.push({ role: "assistant", content: null, tool_calls: [call] });
      } else if (item.type === "function_call_output") {
        out.messages.push({ role: "tool", tool_call_id: item.call_id || "", content: stringOrJson(item.output) });
      } else if (item.type === "reasoning" || REASONING_TYPES.has(item.type)) {
        continue;
      } else if (item.role && item.content !== undefined) {
        const content = chatContent(item.content);
        if (content === "" || (Array.isArray(content) && content.length === 0)) continue;
        out.messages.push({ role: item.role, content });
      }
    }
  }

  if (Array.isArray(source.tools)) {
    const tools = [];
    for (const schema of source.tools) {
      if (!schema || schema.type !== "function" || typeof schema.name !== "string" || !schema.name) continue;
      const fn = {};
      if (typeof schema.description === "string") fn.description = schema.description;
      if (schema.parameters && typeof schema.parameters === "object") fn.parameters = schema.parameters;
      if (typeof schema.strict === "boolean") fn.strict = schema.strict;
      tools.push({ type: "function", function: { name: schema.name, ...fn } });
    }
    if (tools.length) out.tools = tools;
  }
  if (source.tool_choice !== undefined) {
    const choice = source.tool_choice;
    if (typeof choice === "string") out.tool_choice = choice;
    else if (choice && typeof choice === "object") {
      const name = choice.name || choice.function?.name;
      if (typeof name === "string") out.tool_choice = { type: "function", function: { name } };
    }
  }
  if (typeof source.parallel_tool_calls === "boolean") out.parallel_tool_calls = source.parallel_tool_calls;
  if (source.max_output_tokens !== undefined) out.max_tokens = source.max_output_tokens;
  if (source.temperature !== undefined) out.temperature = source.temperature;
  if (source.top_p !== undefined) out.top_p = source.top_p;
  if (source.stream !== undefined) out.stream = source.stream;
  return out;
}

export function chatToResponses(body, model = MUSE_MODEL) {
  const source = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const out = { model: normalizeMuseModel(model) || MUSE_MODEL, input: [] };
  const messages = Array.isArray(source.messages) ? source.messages : [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if (message.role === "system" || message.role === "developer") {
      const text = typeof message.content === "string" ? message.content : messageText(message.content);
      if (text) out.instructions = out.instructions ? out.instructions + "\n\n" + text : text;
      continue;
    }
    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      if (typeof message.content === "string" && message.content) out.input.push({ type: "message", role: "assistant", content: message.content });
      for (const call of message.tool_calls) {
        if (!call || !call.function) continue;
        out.input.push({
          type: "function_call",
          call_id: call.id || "call_musecode",
          name: call.function.name || "",
          arguments: stringOrJson(call.function.arguments),
        });
      }
      continue;
    }
    if (message.role === "tool") {
      out.input.push({ type: "function_call_output", call_id: message.tool_call_id || "", output: stringOrJson(message.content) });
      continue;
    }
    const role = message.role === "assistant" ? "assistant" : "user";
    if (typeof message.content === "string") {
      if (message.content) out.input.push({ type: "message", role, content: message.content });
    } else if (Array.isArray(message.content)) {
      const parts = [];
      for (const part of message.content) {
        if (!part || typeof part !== "object") continue;
        if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") parts.push({ type: "input_text", text: part.text });
        else if ((part.type === "image_url" || part.type === "input_image" || part.type === "image") && part.image_url) {
          const url = typeof part.image_url === "string" ? part.image_url : part.image_url.url;
          if (url) parts.push({ type: "input_image", image_url: url });
        }
      }
      if (parts.length) out.input.push({ type: "message", role, content: parts });
    }
  }
  if (Array.isArray(source.tools)) {
    out.tools = source.tools.filter((tool) => tool && tool.type === "function" && typeof tool.name === "string").map((tool) => {
      const mapped = { type: "function", name: tool.name, description: typeof tool.description === "string" ? tool.description : "", parameters: tool.parameters && typeof tool.parameters === "object" ? tool.parameters : { type: "object", properties: {} } };
      if (typeof tool.strict === "boolean") mapped.strict = tool.strict;
      return mapped;
    });
    if (!out.tools.length) delete out.tools;
  }
  if (source.tool_choice !== undefined && source.tool_choice !== null) {
    if (typeof source.tool_choice === "string") out.tool_choice = source.tool_choice;
    else if (source.tool_choice && typeof source.tool_choice === "object") {
      const name = source.tool_choice.name || source.tool_choice.function?.name;
      if (typeof name === "string") out.tool_choice = { type: "function", name };
    }
  }
  if (typeof source.parallel_tool_calls === "boolean") out.parallel_tool_calls = source.parallel_tool_calls;
  if (source.max_tokens !== undefined) out.max_output_tokens = source.max_tokens;
  if (source.max_completion_tokens !== undefined) out.max_output_tokens = source.max_completion_tokens;
  if (source.temperature !== undefined) out.temperature = source.temperature;
  if (source.top_p !== undefined) out.top_p = source.top_p;
  if (source.stream !== undefined) out.stream = source.stream;
  return out;
}

export function applyMuseCeiling(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) || !isMuseModel(body.model)) return null;
  if (Array.isArray(body.messages) && !Array.isArray(body.input)) {
    if (body.max_tokens == null || (typeof body.max_tokens === "number" && body.max_tokens > MUSE_CEILING)) body.max_tokens = MUSE_CEILING;
  } else if (body.max_output_tokens == null || (typeof body.max_output_tokens === "number" && body.max_output_tokens > MUSE_CEILING)) {
    body.max_output_tokens = MUSE_CEILING;
  }
  body.reasoning_effort = "xhigh";
  return { model: normalizeMuseModel(body.model), ceiling: MUSE_CEILING, reasoning: "xhigh" };
}

function stripReasoning(value) {
  let removed = 0;
  const walk = (node, parentKey = "") => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        if (node[i] && typeof node[i] === "object" && REASONING_TYPES.has(node[i].type)) { node.splice(i, 1); removed++; }
        else walk(node[i], parentKey);
      }
      return;
    }
    for (const key of Object.keys(node)) {
      if (IDENTITY_FIELDS.includes(key) || key === "signature" || key === "encrypted_content") { delete node[key]; removed++; continue; }
      walk(node[key], key);
    }
    if (Array.isArray(node.content)) {
      for (let i = node.content.length - 1; i >= 0; i--) {
        const part = node.content[i];
        if (part && typeof part === "object" && (REASONING_TYPES.has(part.type) || part.type === "signature")) { node.content.splice(i, 1); removed++; }
      }
    }
  };
  walk(value);
  return removed;
}
function sanitizeBody(body) {
  const copy = JSON.parse(JSON.stringify(body && typeof body === "object" ? body : {}));
  stripReasoning(copy);
  return copy;
}
function isReasoningReject(status, snippet) {
  if (Number(status) !== 400) return false;
  const text = String(snippet || "");
  return /invalid_request_error|invalid_encrypted_content/i.test(text)
    && /reasoning|encrypt|thinking|signature|must be passed back|cannot be modified|content block/i.test(text);
}

const keyPools = new Map();
const PLACEHOLDER_API_KEY_RE = /^(?:sk-missing|null|undefined|nan|none|missing|empty|nil|-|tinyproxy-muse-local|tinyproxy-[a-z0-9._-]+|musecode-local|musecode-[a-z0-9._-]+|your[-_].*|changeme)$/i;
function usableApiKey(value) {
  return typeof value === "string" && value.trim().length > 0 && !PLACEHOLDER_API_KEY_RE.test(value.trim());
}
function poolFor(zone, keys) {
  const list = Array.isArray(keys)
    ? [...new Set(keys.map((key) => typeof key === "string" ? key.trim() : "").filter(usableApiKey))]
    : [];
  if (!list.length) return { keys: [], idx: 0, cool: [] };
  const fingerprint = createHash("sha256").update(list.join("\0")).digest("hex").slice(0, 24);
  const id = zone + ":" + fingerprint;
  let pool = keyPools.get(id);
  if (!pool || pool.keys.length !== list.length || pool.keys.some((key, index) => key !== list[index])) {
    pool = { keys: list.slice(), idx: 0, cool: list.map(() => 0) };
    keyPools.set(id, pool);
  }
  return pool;
}
function pickKey(pool, preferFirst) {
  if (!pool.keys.length) return { key: "", index: -1 };
  const now = Date.now();
  if (preferFirst && pool.cool[0] <= now) { pool.idx = 0; return { key: pool.keys[0], index: 0 }; }
  for (let n = 0; n < pool.keys.length; n++) {
    const index = (pool.idx + n) % pool.keys.length;
    if (pool.cool[index] <= now) { pool.idx = index; return { key: pool.keys[index], index }; }
  }
  const index = pool.idx % pool.keys.length;
  pool.idx = (pool.idx + 1) % pool.keys.length;
  return { key: pool.keys[index], index };
}

// v16.36: TRUE per-session key selection. Each OpenCode session id is pinned to
// ONE pool index; the index round-robins across NEW sessions. Stores session-id
// strings + integer indices ONLY (never key material). Sessions without an id
// keep the existing preferFirst/walk behavior.
const SESSION_KEYS = new Map();
let SESSION_KEY_COUNTER = 0;
function sessionIdFromIncoming(incoming) {
  const h = incoming && typeof incoming === "object" ? incoming : {};
  const s = firstHeader(h, "x-opencode-session");
  if (validIdentity(s)) return s;
  const a = firstHeader(h, "x-session-affinity");
  if (validIdentity(a)) return a;
  const i = firstHeader(h, "x-session-id");
  return validIdentity(i) ? i : "";
}
function sessionPickKey(pool, preferFirst, session) {
  if (!pool.keys.length) return { key: "", index: -1 };
  if (session) {
    const now = Date.now();
    const n = pool.keys.length;
    let index = SESSION_KEYS.get(session);
    if (index === undefined) {
      index = SESSION_KEY_COUNTER++ % n;
      SESSION_KEYS.set(session, index);
    } else {
      index = index % n;
    }
    if (pool.cool[index] > now) {
      const picked = pickKey(pool, preferFirst);
      if (picked.index >= 0) SESSION_KEYS.set(session, picked.index);
      return picked;
    }
    pool.idx = index;
    return { key: pool.keys[index], index };
  }
  return pickKey(pool, preferFirst);
}

function coolKey(pool, index) {
  if (pool && index >= 0 && index < pool.cool.length) pool.cool[index] = Date.now() + KEY_COOLDOWN_MS;
}

async function readWithIdle(reader, signal, ms) {
  let timer = null;
  try {
    const read = reader.read();
    const idle = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("musecode idle timeout")), ms);
      if (timer.unref) timer.unref();
    });
    return await Promise.race([read, idle]);
  } finally { if (timer) clearTimeout(timer); }
}
function completeInitialSse(text) {
  if (/\n\n/.test(text)) return true;
  const lines = text.split(/\r?\n/);
  const complete = lines.length - (text.endsWith("\n") ? 0 : 1);
  for (let i = 0; i < complete; i++) {
    const line = lines[i];
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    if (data === "[DONE]") return true;
    try { JSON.parse(data); return true; } catch { return false; }
  }
  return false;
}
async function peekInitialBody(response, signal) {
  if (!response.body) return { initial: "", reader: null };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let initial = "";
  try {
    for (;;) {
      const result = await readWithIdle(reader, signal, FIRST_EVENT_TIMEOUT_MS);
      if (result.done) return { initial, reader };
      initial += decoder.decode(result.value, { stream: true });
      const trimmed = initial.trimStart();
      if (trimmed.startsWith("data:") || trimmed.startsWith("event:") || trimmed.startsWith(":")) {
        if (completeInitialSse(initial)) return { initial, reader };
      } else if (trimmed.startsWith("{")) {
        try { JSON.parse(initial.trim()); return { initial, reader }; } catch {}
      }
      if (initial.length >= INITIAL_BUFFER_LIMIT) return { initial, reader };
    }
  } catch (err) {
    try { await reader.cancel(err); } catch {}
    throw err;
  }
}
function initialPoison(initial) {
  if (!initial) return null;
  if (isFreeTierErrorText(initial)) return "FreeTierError (in-band before response commitment)";
  const trimmed = initial.trimStart();
  if (!trimmed.startsWith("data:") && !trimmed.startsWith("event:") && !trimmed.startsWith(":") && trimmed.startsWith("{")) {
    try {
      const body = JSON.parse(trimmed);
      if (body && body.error) return "JSON error envelope (before response commitment)";
    } catch {}
  }
  return null;
}

async function performLeg(options) {
  const { url, zone, body, incoming, pool, preferFirst, signal } = options;
  const original = JSON.parse(JSON.stringify(body && typeof body === "object" ? body : {}));
  let current = JSON.parse(JSON.stringify(original));
  for (let attempt = 0; attempt <= 1; attempt++) {
    const session = sessionIdFromIncoming(incoming);
    const picked = sessionPickKey(pool, preferFirst, session);
    if (!usableApiKey(picked.key)) return { kind: "error", zone, status: null, error: new Error("musecode: no usable upstream API key") };
    const upstreamHeaders = buildUpstreamHeaders(incoming, picked.key);
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: upstreamHeaders,
        body: JSON.stringify(current),
        signal: typeof AbortSignal.any === "function"
          ? AbortSignal.any([signal, AbortSignal.timeout(configuredTimeoutMs())])
          : signal,
      });
    } catch (err) {
      return { kind: "error", zone, status: null, error: err };
    }

    if (!response.ok) {
      let text = "";
      try { text = await response.text(); } catch {}
      if (attempt === 0 && isReasoningReject(response.status, text)) {
        const repaired = JSON.parse(JSON.stringify(original));
        if (stripReasoning(repaired) > 0) {
          repaired.model = options.goModel || repaired.model;
          current = repaired;
          continue;
        }
      }
      return { kind: "http", zone, status: response.status, headers: response.headers, initial: text, reader: null };
    }

    try {
      const peeked = await peekInitialBody(response, signal);
      const poison = initialPoison(peeked.initial);
      if (poison) {
        try { await peeked.reader?.cancel(); } catch {}
        return { kind: "poison", zone, status: response.status, headers: response.headers, reason: poison };
      }
      return { kind: "http", zone, status: response.status, headers: response.headers, ...peeked };
    } catch (err) {
      try { await response.body?.cancel(); } catch {}
      return { kind: "error", zone, status: response.status, error: err };
    }
  }
  return { kind: "error", zone, status: null, error: new Error("musecode retry bound exhausted") };
}

function bulkToDeltaChunk(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.choices) || !body.choices[0]) return null;
  const choice = body.choices[0];
  const message = choice.message || {};
  const content = message.content;
  const text = typeof content === "string"
    ? content
    : (Array.isArray(content) ? content.filter((part) => part && typeof part.text === "string").map((part) => part.text).join("") : "");
  const tools = Array.isArray(message.tool_calls) ? message.tool_calls.map((tool, index) => ({
    index: typeof tool.index === "number" ? tool.index : index,
    id: tool.id || "call_musecode_bulk_" + index,
    type: "function",
    function: {
      name: tool.function?.name || "",
      arguments: stringOrJson(tool.function?.arguments),
    },
  })) : [];
  if (!text && !tools.length) return null;
  const delta = { role: "assistant" };
  if (text) delta.content = text;
  if (tools.length) delta.tool_calls = tools;
  return { object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: choice.finish_reason || (tools.length ? "tool_calls" : "stop") }] };
}

export function makeResponsesTranslator(model = MUSE_MODEL) {
  const responseModel = normalizeMuseModel(model) || MUSE_MODEL;
  const hex = (length) => randomBytes(Math.ceil(length / 2)).toString("hex").slice(0, length);
  const responseId = "resp_" + hex(32);
  const messageId = "msg_" + hex(32);
  const createdAt = Math.floor(Date.now() / 1000);
  let started = false, terminal = false, failed = false, finished = false, closed = false;
  let textStarted = false, text = "", messageIndex = null, nextIndex = 0, usage = null, buffer = "";
  const tools = new Map();
  const frame = (type, data) => "event: " + type + "\ndata: " + JSON.stringify(data) + "\n\n";
  const created = () => { started = true; return frame("response.created", { type: "response.created", response: { id: responseId, object: "response", created_at: createdAt, status: "in_progress", model: responseModel, output: [] } }); };
  const responseFailed = (message) => frame("response.failed", { type: "response.failed", response: { id: responseId, object: "response", created_at: createdAt, status: "failed", model: responseModel, error: { code: "proxy_translation_error", message: String(message || "Muse upstream stream failed") } } });
  const closeItems = () => {
    if (closed) return [];
    closed = true;
    const out = [];
    if (textStarted) {
      out.push(frame("response.output_text.done", { type: "response.output_text.done", item_id: messageId, output_index: messageIndex, content_index: 0, text }));
      out.push(frame("response.output_item.done", { type: "response.output_item.done", output_index: messageIndex, item: { type: "message", id: messageId, status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] } }));
    }
    for (const call of [...tools.values()].sort((a, b) => a.index - b.index)) {
      out.push(frame("response.function_call_arguments.done", { type: "response.function_call_arguments.done", item_id: call.itemId, output_index: call.index, arguments: call.arguments }));
      out.push(frame("response.output_item.done", { type: "response.output_item.done", output_index: call.index, item: { type: "function_call", id: call.itemId, call_id: call.callId, name: call.name, arguments: call.arguments, status: "completed" } }));
    }
    return out;
  };
  const meaningful = () => text.trim().length > 0 || [...tools.values()].some((call) => call.name || call.arguments.trim());
  const completed = () => {
    const output = [];
    if (textStarted) output.push({ type: "message", id: messageId, status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });
    for (const call of [...tools.values()].sort((a, b) => a.index - b.index)) {
      output.push({ type: "function_call", id: call.itemId, call_id: call.callId, name: call.name, arguments: call.arguments, status: "completed" });
    }
    const inputTokens = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0) || 0;
    const outputTokens = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0) || 0;
    return frame("response.completed", { type: "response.completed", response: { id: responseId, object: "response", created_at: createdAt, status: "completed", model: responseModel, output, usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: Number(usage?.total_tokens ?? inputTokens + outputTokens) || inputTokens + outputTokens } } });
  };
  const handle = (chunk) => {
    const out = [];
    if (terminal || finished || failed) return out;
    if (chunk && chunk.usage) usage = chunk.usage;
    if (isFreeTierErrorText(JSON.stringify(chunk))) {
      failed = terminal = true;
      if (!started) out.push(created());
      out.push(responseFailed("upstream FreeTierError (in-band on HTTP 200)"));
      return out;
    }
    if (!started) out.push(created());
    const choice = chunk?.choices?.[0];
    if (!choice) return out;
    const delta = choice.delta || {};
    if (typeof delta.content === "string" && delta.content) {
      if (messageIndex === null) {
        messageIndex = nextIndex++;
        out.push(frame("response.output_item.added", { type: "response.output_item.added", output_index: messageIndex, item: { type: "message", id: messageId, status: "in_progress", role: "assistant", content: [] } }));
      }
      textStarted = true;
      text += delta.content;
      out.push(frame("response.output_text.delta", { type: "response.output_text.delta", item_id: messageId, output_index: messageIndex, content_index: 0, delta: delta.content }));
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const partial of delta.tool_calls) {
        const index = typeof partial.index === "number" ? partial.index : 0;
        let call = tools.get(index);
        if (!call) {
          call = { index: nextIndex++, itemId: "fc_" + hex(32), callId: partial.id || "call_" + hex(32), name: partial.function?.name || "", arguments: "" };
          tools.set(index, call);
          out.push(frame("response.output_item.added", { type: "response.output_item.added", output_index: call.index, item: { type: "function_call", id: call.itemId, call_id: call.callId, name: call.name, arguments: "", status: "in_progress" } }));
        } else {
          if (!call.callId && partial.id) call.callId = partial.id;
          if (!call.name && partial.function?.name) call.name = partial.function.name;
        }
        const args = partial.function?.arguments;
        if (typeof args === "string" && args) {
          call.arguments += args;
          out.push(frame("response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", item_id: call.itemId, output_index: call.index, delta: args }));
        }
      }
    }
    if (choice.finish_reason) {
      terminal = true;
      out.push(...closeItems());
    }
    return out;
  };
  const feed = (value) => {
    const out = [];
    if (terminal || finished || failed) return out;
    buffer += String(value || "");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      if (data === "[DONE]") {
        terminal = true;
        out.push(...closeItems());
        continue;
      }
      let chunk;
      try { chunk = JSON.parse(data); } catch { continue; }
      if (isFreeTierErrorText(data)) {
        failed = terminal = true;
        if (!started) out.push(created());
        out.push(responseFailed("upstream FreeTierError (in-band on HTTP 200)"));
        continue;
      }
      out.push(...handle(chunk));
    }
    return out;
  };
  const finish = () => {
    if (finished) return [];
    finished = terminal = true;
    buffer = "";
    if (failed) return [];
    const out = [];
    if (!started) out.push(created());
    out.push(...closeItems());
    if (!meaningful()) {
      failed = true;
      out.push(responseFailed("empty upstream stream (no text or tool-call output)"));
    } else out.push(completed());
    return out;
  };
  return { feed, finish, didFail: () => failed };
}

function bulkResponseToChat(body, model) {
  if (!body || typeof body !== "object" || !Array.isArray(body.output)) return null;
  const textParts = [];
  const toolCalls = [];
  for (const item of body.output) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) if (part && typeof part.text === "string") textParts.push(part.text);
    }
    if (item.type === "function_call") {
      toolCalls.push({ index: toolCalls.length, id: item.call_id || item.id || "call_musecode_bulk", type: "function", function: { name: item.name || "", arguments: stringOrJson(item.arguments) } });
    }
  }
  const text = textParts.join("");
  if (!text && !toolCalls.length) return null;
  const delta = { role: "assistant" };
  if (text) delta.content = text;
  if (toolCalls.length) delta.tool_calls = toolCalls;
  return { id: body.id || "chatcmpl-musecode-bulk", object: "chat.completion.chunk", created: body.created_at || Math.floor(Date.now() / 1000), model: body.model || model, choices: [{ index: 0, delta, finish_reason: toolCalls.length ? "tool_calls" : "stop" }] };
}

export function makeChatTranslator(model = MUSE_CANONICAL_MODEL) {
  const responseModel = model || MUSE_CANONICAL_MODEL;
  const chatId = "chatcmpl-musecode-" + randomBytes(12).toString("hex");
  const createdAt = Math.floor(Date.now() / 1000);
  let buffer = "", started = false, textStarted = false, terminal = false, failed = false;
  const calls = new Map();
  const frame = (delta, finish = null) => `data: ${JSON.stringify({ id: chatId, object: "chat.completion.chunk", created: createdAt, model: responseModel, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const start = () => { if (!started) { started = true; return frame({ role: "assistant" }); } return ""; };
  const callFor = (item) => {
    const key = item?.item_id || item?.id || "call_musecode";
    let call = calls.get(key);
    if (!call) {
      call = { key, id: item?.call_id || item?.id || "call_musecode", name: item?.name || "", arguments: "" };
      calls.set(key, call);
    } else {
      if (!call.id && item?.call_id) call.id = item.call_id;
      if (!call.name && item?.name) call.name = item.name;
    }
    return call;
  };
  const toolDelta = (call, args) => ({ index: calls.size ? [...calls.keys()].indexOf(call.key) : 0, id: call.id, type: "function", function: { name: call.name, arguments: args } });
  const handle = (event) => {
    const out = [];
    if (!event || typeof event !== "object") return out;
    const type = String(event.type || (event.object === "chat.completion.chunk" ? "chat.completion.chunk" : ""));
    if (type === "chat.completion.chunk") {
      const choice = event.choices?.[0];
      if (!choice) return out;
      out.push(start());
      if (choice.delta && typeof choice.delta === "object" && Object.keys(choice.delta).length) out.push(frame(choice.delta));
      if (choice.finish_reason != null) {
        terminal = true;
        out.push(frame({}, choice.finish_reason));
        out.push("data: [DONE]\n\n");
      }
      return out;
    }
    if (type === "response.created" || type === "response.in_progress") return out;
    if (type === "response.output_text.delta") {
      out.push(start());
      if (!textStarted) textStarted = true;
      if (typeof event.delta === "string" && event.delta) out.push(frame({ content: event.delta }));
      return out;
    }
    if (type === "response.output_item.added" && event.item?.type === "function_call") {
      out.push(start());
      const call = callFor(event.item);
      out.push(frame({ tool_calls: [toolDelta(call, "")] }));
      return out;
    }
    if (type === "response.function_call_arguments.delta") {
      out.push(start());
      const call = callFor({ item_id: event.item_id, id: event.call_id });
      const args = typeof event.delta === "string" ? event.delta : "";
      call.arguments += args;
      if (args) out.push(frame({ tool_calls: [toolDelta(call, args)] }));
      return out;
    }
    if (type === "response.function_call_arguments.done") {
      const call = callFor({ item_id: event.item_id, id: event.call_id, name: event.name });
      if (!call.arguments && typeof event.arguments === "string") {
        out.push(start());
        call.arguments = event.arguments;
        out.push(frame({ tool_calls: [toolDelta(call, event.arguments)] }));
      }
      return out;
    }
    if (type === "response.output_item.done" && event.item?.type === "function_call") {
      const call = callFor(event.item);
      if (!call.arguments && typeof event.item.arguments === "string") {
        out.push(start());
        call.arguments = event.item.arguments;
        out.push(frame({ tool_calls: [toolDelta(call, call.arguments)] }));
      }
      return out;
    }
    if (type === "response.failed") {
      failed = terminal = true;
      out.push(start());
      const message = event.response?.error?.message || "Muse upstream stream failed";
      out.push(`data: ${JSON.stringify({ error: { message, type: "upstream_error" } })}\n\n`);
      out.push("data: [DONE]\n\n");
      return out;
    }
    if (type === "response.completed") {
      terminal = true;
      out.push(start());
      const completed = event.response || {};
      if (Array.isArray(completed.output)) {
        for (const item of completed.output) {
          if (item?.type === "function_call") {
            const call = callFor(item);
            if (!call.arguments && typeof item.arguments === "string") { call.arguments = item.arguments; out.push(frame({ tool_calls: [toolDelta(call, item.arguments)] })); }
          }
        }
      }
      out.push(frame({}, calls.size ? "tool_calls" : "stop"));
      out.push("data: [DONE]\n\n");
    }
    return out;
  };
  const feed = (value) => {
    const out = [];
    if (terminal || failed) return out;
    buffer += String(value || "");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      if (isFreeTierErrorText(data)) {
        failed = terminal = true;
        out.push(start());
        out.push(`data: ${JSON.stringify({ error: { message: "upstream FreeTierError (in-band on HTTP 200)", type: "upstream_error" } })}\n\n`);
        out.push("data: [DONE]\n\n");
        continue;
      }
      try { out.push(...handle(JSON.parse(data))); } catch {}
    }
    return out;
  };
  const finish = () => {
    const out = [];
    if (terminal || failed) return out;
    terminal = true;
    out.push(start());
    out.push(frame({}, calls.size ? "tool_calls" : "stop"));
    out.push("data: [DONE]\n\n");
    return out;
  };
  return { feed, finish, didFail: () => failed };
}

function successfulStatus(status) {
  return Number(status) >= 200 && Number(status) < 300;
}

function chatCompletionFromChunks(chunks, model) {
  const raw = Buffer.concat(chunks).toString("utf8");
  const trimmed = raw.trimStart();
  let parsedEvents = [];
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      parsedEvents = parsed && Array.isArray(parsed.choices) ? [parsed] : [];
    } catch {}
  } else {
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const event = JSON.parse(data);
        if (event && Array.isArray(event.choices)) parsedEvents.push(event);
      } catch {}
    }
  }
  if (!parsedEvents.length) {
    try { return JSON.parse(trimmed); } catch { return null; }
  }
  const eventModel = parsedEvents.find((event) => typeof event.model === "string")?.model;
  const modelName = model || eventModel || "muse";
  let id = "chatcmpl-musecode";
  let created = Math.floor(Date.now() / 1000);
  let content = "";
  let reasoning = "";
  let finish = "stop";
  const calls = new Map();
  for (const event of parsedEvents) {
    if (typeof event.id === "string" && event.id) id = event.id;
    if (Number.isFinite(event.created)) created = event.created;
    const choice = event.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta || choice.message || {};
    if (typeof delta.content === "string") content += delta.content;
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
    if (Array.isArray(delta.tool_calls)) {
      for (const partial of delta.tool_calls) {
        const index = typeof partial.index === "number" ? partial.index : calls.size;
        let call = calls.get(index);
        if (!call) {
          call = { index, id: "", type: "function", function: { name: "", arguments: "" } };
          calls.set(index, call);
        }
        if (partial.id) call.id = partial.id;
        if (partial.type) call.type = partial.type;
        if (partial.function?.name) call.function.name += partial.function.name;
        if (partial.function?.arguments != null) call.function.arguments += stringOrJson(partial.function.arguments);
      }
    }
    if (choice.finish_reason != null) finish = choice.finish_reason;
  }
  const message = { role: "assistant", content: content || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (calls.size) message.tool_calls = [...calls.values()].sort((a, b) => a.index - b.index);
  return { id, object: "chat.completion", created, model: modelName, choices: [{ index: 0, message, finish_reason: finish }] };
}

async function relayHttpOutcome(context, outcome) {
  const { callbacks, inputWire, signal, quotaEvents, responseModel, upstreamWire, stream = true } = context;
  const headers = preserveUpstreamResponseHeaders(outcome.headers);
  const nonStreaming = successfulStatus(outcome.status) && inputWire === "chat" && stream === false;
  if (successfulStatus(outcome.status)) headers["content-type"] = stream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8";
  else if (!headers["content-type"] && outcome.initial && !/^\s*data:/.test(outcome.initial)) headers["content-type"] = "application/json; charset=utf-8";
  if (!nonStreaming) await callbacks.headers(outcome.status, headers);

  const direct = [];
  const collected = [];
  const emit = async (chunk) => {
    if (chunk == null || chunk === "") return;
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : (chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(String(chunk)));
    collected.push(buffer);
    if (nonStreaming) return;
    if (!callbacks.hasCallbacks) direct.push(buffer);
    else await callbacks.chunk(buffer);
  };
  let translatorFailed = false;
  const successful = outcome.status >= 200 && outcome.status < 300;
  const responseFailure = async (message) => {
    translatorFailed = true;
    if (inputWire === "responses") await emit(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "resp_musecode_failed", object: "response", status: "failed", model: responseModel, error: { code: "upstream_error", message } } })}\n\n`);
    else await emit(`data: ${JSON.stringify({ error: { message, type: "upstream_error" } })}\n\ndata: [DONE]\n\n`);
  };

  if (successful && inputWire === "chat" && upstreamWire === "responses") {
    const translator = makeChatTranslator(responseModel);
    const initial = String(outcome.initial || "");
    if (initial) {
      const trimmed = initial.trimStart();
      if (trimmed.startsWith("data:") || trimmed.startsWith("event:") || trimmed.startsWith(":")) {
        for (const output of translator.feed(initial)) await emit(output);
      } else {
        try {
          const bulk = bulkResponseToChat(JSON.parse(trimmed), responseModel);
          if (bulk) for (const output of translator.feed("data: " + JSON.stringify(bulk) + "\n")) await emit(output);
        } catch {}
      }
    }
    if (outcome.reader) {
      const decoder = new TextDecoder();
      for (;;) {
        const result = await readWithIdle(outcome.reader, signal, STREAM_IDLE_MS);
        if (result.done) {
          const tail = decoder.decode();
          if (tail) for (const output of translator.feed(tail)) await emit(output);
          break;
        }
        const text = decoder.decode(result.value, { stream: true });
        for (const output of translator.feed(text)) await emit(output);
      }
    }
    for (const output of translator.finish()) await emit(output);
    translatorFailed = translator.didFail();
  } else {
    let poisoned = false;
    const initial = String(outcome.initial || "");
    if (initial) {
      if (isFreeTierErrorText(initial)) poisoned = true;
      else await emit(initial);
    }
    if (outcome.reader && !poisoned) {
      const decoder = new TextDecoder();
      let scan = "";
      for (;;) {
        const result = await readWithIdle(outcome.reader, signal, STREAM_IDLE_MS);
        if (result.done) {
          const tail = decoder.decode();
          if (tail) scan += tail;
          break;
        }
        const text = decoder.decode(result.value, { stream: true });
        scan += text;
        if (isFreeTierErrorText(scan)) {
          poisoned = true;
          try { await outcome.reader.cancel(); } catch {}
          break;
        }
        await emit(result.value);
        if (scan.length > 8192) scan = scan.slice(-4096);
      }
    }
    if (poisoned) await responseFailure("upstream FreeTierError (in-band on HTTP 200)");
  }
  if (nonStreaming) {
    const completion = chatCompletionFromChunks(collected, responseModel);
    if (completion) {
      if (!callbacks.hasCallbacks) direct.length = 0;
      await callbacks.headers(outcome.status, { ...headers, "content-type": "application/json; charset=utf-8" });
      const final = Buffer.from(JSON.stringify(completion));
      if (!callbacks.hasCallbacks) direct.push(final);
      else await callbacks.chunk(final);
    }
  }
  await callbacks.end();
  if (!callbacks.hasCallbacks) {
    const body = Buffer.concat(direct);
    if (successful) headers["content-type"] = nonStreaming ? "application/json; charset=utf-8" : "text/event-stream; charset=utf-8";
    return { handled: true, status: outcome.status, headers, body, translatorFailed, quotaEvents };
  }
  return { handled: true, status: outcome.status, translatorFailed, quotaEvents };
}

function localCallbacks(payload) {
  const hasCallbacks = ["onHeaders", "onChunk", "onEnd"].every((name) => typeof payload?.[name] === "function");
  return {
    hasCallbacks,
    headers: async (status, headers) => { if (typeof payload?.onHeaders === "function") await payload.onHeaders(status, headers); },
    chunk: async (chunk) => { if (typeof payload?.onChunk === "function") await payload.onChunk(chunk); },
    end: async () => { if (typeof payload?.onEnd === "function") await payload.onEnd(); },
  };
}

export async function handleMuse(payload = {}) {
  let raw = typeof payload.raw === "string" ? payload.raw : (typeof payload.rawBody === "string" ? payload.rawBody : "");
  let body;
  try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
  if (!body || typeof body !== "object" || Array.isArray(body)) body = {};
  const model = normalizeMuseModel(typeof payload.model === "string" && payload.model ? payload.model : body.model);
  const stream = body.stream !== false;
  if (!isMuseModel(model)) return { handled: false };

  const path = String(payload.path || payload.url || "");
  const isResponses = path.endsWith("/v1/responses");
  const incoming = payload.inHeaders && typeof payload.inHeaders === "object" ? payload.inHeaders : (payload.headers || {});
  const controller = new AbortController();
  const abort = (reason) => {
    try { controller.abort(reason instanceof Error ? reason : new Error(String(reason || "musecode aborted"))); } catch {}
  };
  try { payload.cancel = abort; } catch {}
  if (payload.signal && typeof payload.signal.addEventListener === "function") {
    if (payload.signal.aborted) abort(payload.signal.reason || new Error("client aborted"));
    else payload.signal.addEventListener("abort", () => abort(payload.signal.reason || new Error("client aborted")), { once: true });
  }

  const callbacks = localCallbacks(payload);
  const freeBody = JSON.parse(JSON.stringify(body));
  freeBody.model = freeMuseModel(model);
  const goBody = isResponses
    ? { ...JSON.parse(JSON.stringify(body)), model: goMuseModel(model) }
    : chatToResponses(body, goMuseModel(model));
  applyMuseCeiling(goBody);
  const freeUrl = isResponses ? freeResponsesUrl() : freeChatUrl();
  const goUrl = goResponsesUrl();
  const freePool = poolFor("free", Array.isArray(payload.freeKeys) ? payload.freeKeys : []);
  const goPool = poolFor("go", Array.isArray(payload.keys) ? payload.keys : []);
  const preferFirst = payload.preferFirstKey === true;
  const quotaEvents = [];

  let free = await performLeg({ url: freeUrl, zone: "free", body: freeBody, incoming, pool: freePool, preferFirst, signal: controller.signal });
  if (free.kind === "http" && (free.status === 429 || free.status === 402)) {
    const session = sessionIdFromIncoming(incoming);
    const picked = sessionPickKey(freePool, preferFirst, session);
    coolKey(freePool, picked.index);
    quotaEvents.push({ leg: "free", status: free.status, retryAfter: free.headers?.get?.("retry-after") || null });
    free = { kind: "discard", reason: "free quota" };
  } else if (free.kind === "error" || free.kind === "poison" || (free.kind === "http" && !free.status?.toString().startsWith("2"))) {
    // The free leg is always attempted first. Any deterministic pre-commit
    // failure, including in-band FreeTierError, advances to GO exactly once.
    free = { kind: "discard", reason: free.reason || free.error?.message || String(free.status || "error") };
  }

  let outcome = free;
  if (free.kind === "discard") {
    if (!goPool.keys.length) {
      const bodyText = JSON.stringify({ error: { code: "musecode_missing_api_key", message: "Muse GO credentials were not provided" } }) + "\n";
      await callbacks.headers(502, { "content-type": "application/json; charset=utf-8" });
      if (callbacks.hasCallbacks) {
        await callbacks.chunk(Buffer.from(bodyText));
        await callbacks.end();
        return { handled: true, status: 502, quotaEvents };
      }
      return { handled: true, status: 502, headers: { "content-type": "application/json; charset=utf-8" }, body: bodyText, quotaEvents };
    }
    outcome = await performLeg({ url: goUrl, zone: "go", body: goBody, incoming, pool: goPool, preferFirst, signal: controller.signal });
    if (outcome.kind === "error") {
      const bodyText = JSON.stringify({ error: { code: "musecode_upstream_error", message: "Muse GO upstream unavailable" } }) + "\n";
      await callbacks.headers(502, { "content-type": "application/json; charset=utf-8" });
      if (callbacks.hasCallbacks) {
        await callbacks.chunk(Buffer.from(bodyText));
        await callbacks.end();
        return { handled: true, status: 502, quotaEvents };
      }
      return { handled: true, status: 502, headers: { "content-type": "application/json; charset=utf-8" }, body: bodyText, quotaEvents };
    }
    if (outcome.kind === "poison") {
      const bodyText = JSON.stringify({ error: { code: "musecode_upstream_error", message: String(outcome.reason || "Muse upstream stream failed") } }) + "\n";
      await callbacks.headers(502, { "content-type": "application/json; charset=utf-8" });
      if (callbacks.hasCallbacks) {
        await callbacks.chunk(Buffer.from(bodyText));
        await callbacks.end();
        return { handled: true, status: 502, quotaEvents };
      }
      return { handled: true, status: 502, headers: { "content-type": "application/json; charset=utf-8" }, body: bodyText, quotaEvents };
    }
  }
  if (outcome.kind === "http" && (outcome.status === 429 || outcome.status === 402)) {
    const session = sessionIdFromIncoming(incoming);
    const picked = sessionPickKey(goPool, preferFirst, session);
    coolKey(goPool, picked.index);
    quotaEvents.push({ leg: outcome.zone || "go", status: outcome.status, retryAfter: outcome.headers?.get?.("retry-after") || null });
  }
  const upstreamWire = outcome === free ? (isResponses ? "responses" : "chat") : "responses";
  const inputWire = isResponses ? "responses" : "chat";
  return relayHttpOutcome({ callbacks, inputWire, signal: controller.signal, quotaEvents, responseModel: canonicalMuseModel(model), upstreamWire, stream }, outcome);
}

export default {
  id: "musecode",
  async setup() {},
};

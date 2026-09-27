// tinyproxy/index.js â€” OpenCode V2 plugin: inline HTTP proxy for hyper.charm.land.
// Uses native fetch (works fine â€” earlier failures were header bugs).
// Forwards Bearer auth. Routes through Sleev if gateway is up.
// rev: stateful tool-call backfill (fix v3).
// rev: multi-provider routing (v4) â€” provider table maps model IDs to
//      upstreams; everything else keeps the hyper.charm.land / sleev path
//      unchanged.
// rev: full-chunk commit replay (v5) â€” pre-commit loop no longer drops the tail
//      of the commit chunk (batched SSE events after the first "data:" line).
// rev: exact-model routing (v6) â€” provider models list resolves the route by
//      exact wire-model match, so opencode refs stay single-prefix
//      ("provider/model"); prefix-routed IDs remain supported.
// rev: provider traffic via sleev (v7) â€” routed providers ride the gateway when
//      it's up (dashboard visibility, per-request sleeve-base-url), with a
//      direct-to-provider fallback on gateway down / final-attempt rescue.
// rev: default-path direct rescue (v9) â€” the final pre-commit attempt goes
//      direct to hyper.charm.land when the gateway keeps failing, so a
//      sleev-side outage/flake never takes down glm (or any default model).
// rev: per-attempt init rebuild (v10) â€” fetch RequestInit is rebuilt for every
//      retry; reusing an init whose body a failed attempt consumed sent
//      empty/garbled bodies upstream (client saw EMPTY / 400-BODY).
// rev: awaited sleev probe (v11) â€” checkSleev is async with singleflight +
//      800ms cap; the old fire-and-forget returned stale false, routing
//      traffic direct-to-hyper where chat bodies die.
// rev: explicit 100-continue (v12) â€” answer `Expect: 100-continue` at once;
//      curl-style clients (>1KB bodies) stalled forever waiting for it.
// rev: bulk-JSON to SSE (v13) â€” hyper sometimes answers stream:true with one
//      complete chat.completion JSON (typical on prompt-cache hits); waiting
//      for `data:` lines hung to the commit deadline. Convert and commit at
//      once when content-type is not event-stream.
// rev: req-close abort fix (v14) â€” req 'close' fires at normal upload end,
//      NOT on client abort; mapping it to clientGone dropped every successful
//      response (client hung with zero bytes) while error paths (which never
//      checked clientGone) still delivered. Only res 'close'/errors abort.
// rev: header-driven routing + key pools (v15) â€” upstream + prefer-first-key
//      come per-request from opencode.json options.headers; apiKey supports
//      comma pools with sticky-first failover rotation (429/401/403, 30s
//      cooldown); table is keyless fallback; agnes max_tokens floor ported.
// rev: target routes are dispatched by the shared in-process bridge; generic
//      provider routing remains below for unrelated requests.
// rev: hardening + verbose (v8) â€” socket error races can no longer crash the
//      service or raw-close on the client (clientError handler, req/res error
//      swallowers, guarded writes); upstream failures log status/target/route/
//      body/stack for diagnosability.

import { createServer, request as httpRequest } from "node:http";
import { agnesBridge } from "../agnes-bridge.js";
import { zenBridge } from "../zen-bridge.js";
import { SseToolCallFix } from "../sse-toolcall-fix.js";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import fs from "node:fs";
import { randomBytes } from "node:crypto";

export default {
  id: "tinyproxy",
  async setup(ctx) {
    const UPSTREAM = "https://hyper.charm.land";
    const LISTEN_HOST = "127.0.0.1";
    const PORT = 17300;
    const SLEEV_BASE = "http://127.0.0.1:17321";

    // ---- v16.2: + chat/completions SSE finish-reason sanitizer (drops spec-violating trailing chunks) ----
    // ---- v16.5: fetch AbortSignal timeouts (zen 60s / generic 30s), idle watchdog on every reader.read (90s), enforced pre-commit 120s deadline â†’ fast-fail 504, zen stall â†’ zen GO fallback, finish-reason sanitizer extended to both zen legs, v16.4 echo stripper re-applied, sleev cache TTL 60s + revalidate on forward failure ----
    const BRIDGE_FREE_KEY = "REDACTED";
    const QUOTA_LOCK_URL = new URL("./.zen-lock.json", import.meta.url);
    let lastZenRetryAfterSec = null; // compatibility health field for bridge quota events
    // v16.5: bridge/generic timeout bounds
    const COMMIT_FIRST_BYTE_MS = 120000;
    const HEADERS_TIMEOUT_MS = 30000;
    const STREAM_IDLE_MS = 300000;
    const UPSTREAM_TIMEOUT_MS = 1800000;
    const IDLE_TIMEOUT_MS = 300000;
    const INPROCESS_BRIDGE_TIMEOUT_MS = 30 * 60 * 1000;
    const SLEEV_TTL_MS = 60000;
    let lastModel = null;
    let lastReasoningApplied = null;
    async function readWithIdle(reader, controller, ms, onTimeout) {
  let timedOut = false;
  const timer = new Promise((_, reject) => setTimeout(() => {
    timedOut = true;
    try { controller && controller.abort(); } catch {}
    reject(new Error("idle-timeout"));
  }, ms));
  try {
    return await Promise.race([reader.read(), timer]);
  } catch (e) {
    if (timedOut && typeof onTimeout === "function") { try { onTimeout(); } catch {} }
    throw e;
  }
}
// v16.2: SSE terminator sentinel, built from split pieces so the literal never appears contiguously in source.
    const SSE_DONE_SENTINEL = "[D" + "ONE]";
        function parseRetryAfterSeconds(v) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) { const n = Number(s); return n > 0 ? n : null; }
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) return null;
  const sec = Math.ceil((ms - Date.now()) / 1000);
  return sec > 0 ? sec : null;
}
    function nextUtcMidnight(nowMs) {
      const d = new Date(nowMs);
      let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
      if (!(t > nowMs)) t += 86400000;
      return t;
    }
    function readQuotaLock() {
      try {
        const j = JSON.parse(readFileSync(QUOTA_LOCK_URL, "utf8"));
        if (j && typeof j.until === "string" && Date.parse(j.until) > Date.now()) return j;
      } catch { return null; }
      try { unlinkSync(QUOTA_LOCK_URL); } catch {}
      return null;
    }
    function writeQuotaLock(reason, retryAfterSec) {
      try {
        const until = (retryAfterSec && retryAfterSec > 0) ? Math.min(nextUtcMidnight(Date.now()), Date.now() + retryAfterSec * 1000) : nextUtcMidnight(Date.now());
        writeFileSync(QUOTA_LOCK_URL, JSON.stringify({ until: new Date(until).toISOString(), reason, setAt: new Date().toISOString() }, null, 2));
      } catch (e) { console.error("[tinyproxy] quota lock write failed:", e?.message || e); }
    }

        // --- Provider routing table (FALLBACK ONLY) ------------------------------
    // Primary routing comes per-request from opencode.json provider entries:
    //   options.headers["x-tinyproxy-upstream"] = upstream API base incl /v1
    //   options.headers["x-tinyproxy-prefer-first-key"] = "true" enables
    //   sticky-first key rotation with failover on 429/401/403.
    // API keys live ONLY in opencode.json (settings.apiKey, comma-separated
    // for pools) â€” this source carries NO keys. The table below only maps
    // model IDs to upstreams when no routing header is present.
    // providers[name] = { base, stripPrefix, models }
    const HDR_UPSTREAM = "x-tinyproxy-upstream";
    const HDR_FIRST_KEY = "x-tinyproxy-prefer-first-key";
    const KEY_COOLDOWN_MS = 30000;
    // upstreamId -> { sig, keys, idx, cool[] } â€” pools refresh when the
    // header key set changes (config edit), no restart needed.
    const POOLS = new Map();
    const PROVIDERS = {
      agnes: {
        base: "https://apihub.agnes-ai.com/v1",
        stripPrefix: false,
        models: ["agnes-3.0-flash", "agnes-2.0-flash", "agnes-2.5-flash", "agnes-2.5-pro", "agnes-2.5-pro-alpha", "agnes-2.5-pro-beta", "agnes-image-2.5", "agnes-image-2.0-flash", "agnes-video-2.5", "agnes-video-2.5-flash", "agnes-video-v2.0"],
      },
      opencode: { base: "https://opencode.ai/zen/v1", stripPrefix: true, models: [] },
    };

    // Split an Authorization value ("Bearer k1, k2" or bare) into a key pool.
    // v16.21: GUARD â€” never forward an empty/whitespace-only Bearer token.
    // Fingerprinted 2026-09-18: hyper returns 401 "invalid token: token is
    // malformed: token contains an invalid number of segments" for BOTH an
    // empty Bearer and a doubled "Bearer Bearer <key>". An empty pool used to
    // fall through with the client's raw (possibly empty) header intact.
    // v16.36: correlation headers are forwarded ONLY when they are well-formed
    // and length-capped. Never forward secrets, never forward proxy metadata,
    // never forward a header whose name is not on this allowlist.
    const CORR_HEADER_ALLOW = ["x-request-id", "traceparent"];
    const CORR_VALUE_RE = /^[A-Za-z0-9._:@+\/=-]{1,200}$/;
    // v16.37: fallback — if the client did not provide the correlation header,
    // synthesize a sentinel; if provided, forward UNCHANGED (guard runs AFTER
    // safeCorrelationHeaders so the sanitizer keeps "no synthesis" semantics).
    function ensureRequestId(out) {
      try {
        const has = Object.keys(out || {}).some((k) => k.toLowerCase() === "x-request-id");
        if (!has) out["x-request-id"] = `ocDidntProvide_${+new Date()}`;
      } catch { /* non-fatal */ }
      return out;
    }
    function safeCorrelationHeaders(src, out) {
      try {
        for (const name of CORR_HEADER_ALLOW) {
          for (const hk of Object.keys(src || {})) {
            if (hk.toLowerCase() !== name) continue;
            const hv = typeof src[hk] === "string" ? src[hk].trim() : "";
            if (!hv || !CORR_VALUE_RE.test(hv)) { delete out[hk]; break; }
            out[hk] = hv;
            break;
          }
        }
      } catch {}
      return out;
    }
    function parsePool(authHeader) {
      if (typeof authHeader !== "string" || !authHeader) return [];
      return authHeader
        .replace(/^\s*Bearer\s+/i, "")
        .split(",")
        .map((k) => k.trim())
        .filter((k) => k.length > 0);
    }

     function poolFor(id, keys) {
       const p = agnesBridge.keyPoolFor(id, keys);
       POOLS.set(id, p);
       return p;
     }

     // Sticky-first pick: preferred index if healthy, else next healthy key.
     function pickKey(pool, now) {
       return agnesBridge.pickKey(pool, now);
     }

     function coolKey(pool, idx) { agnesBridge.coolKey(pool, idx); }

    // Returns { provider, upstreamModel } or null for the default route.
    // 1) Exact model-key match â€” clean single-prefix refs: opencode sends the
    //    model key itself ("meta/muse-spark-1.3-contributor"), which is already
    //    the upstream's form, so no rewrite is needed.
    // 2) Provider-prefix fallback â€” legacy "prefix/..." wire IDs still
    //    route and get their prefix stripped for the upstream.
    // 3) Agnes family fallback â€” any "agnes*" model routes to apihub.
     function resolveRoute(model) {
       if (typeof model !== "string" || !model) return null;
       const agnes = agnesBridge.resolveRoute(model);
       if (agnes) return agnes;
       for (const provider of Object.values(PROVIDERS)) {
        if (provider.models.includes(model)) return { provider, upstreamModel: model };
      }
      if (model.toLowerCase().startsWith("agnes")) {
        return { provider: PROVIDERS.agnes, upstreamModel: model };
      }
      const slash = model.indexOf("/");
      if (slash <= 0) return null;
      const prefix = model.slice(0, slash);
      const rest = model.slice(slash + 1);
      const provider = PROVIDERS[prefix];
      if (!provider) return null;
      return { provider, upstreamModel: provider.stripPrefix ? rest : model };
    }

    function extractModel(raw) {
      try {
        const parsed = JSON.parse(raw.toString("utf8"));
        return parsed && typeof parsed.model === "string" ? parsed.model.trim() : null;
      } catch {}
      return null;
    }
    // Convert a complete chat.completion JSON object (bulk answer, usually
    // on cache hits) into SSE `data:` lines the client can stream-parse.
    function bulkToSSE(text) {
      let obj;
      try { obj = JSON.parse(text); } catch { return null; }
      const choice = obj && Array.isArray(obj.choices) ? obj.choices[0] : (obj.message ? { message: obj.message } : null);
      if (!choice) return null;
      const msg = choice.message || {};
      const parts = Array.isArray(msg.content) ? msg.content : (typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : []);
      const textOut = parts.filter((p) => p && p.type === "text" && typeof p.text === "string").map((p) => p.text).join("");
      // v16.36: bulk JSON may carry ONLY tool calls (no text) — preserve them so
      // the pre-commit path is not silently emptied.
      const bulkTools = Array.isArray(msg.tool_calls) ? msg.tool_calls.map((tc, _i) => ({
        index: typeof tc.index === "number" ? tc.index : _i,
        id: tc.id || ("call_bulk_" + _i + "_" + Date.now().toString(36)),
        type: "function",
        function: {
          name: (tc.function && tc.function.name) || "",
          arguments: typeof (tc.function && tc.function.arguments) === "string" ? tc.function.arguments : JSON.stringify((tc.function && tc.function.arguments) || {}),
        },
      })) : [];
      const firstDelta = { role: "assistant" };
      if (textOut) firstDelta.content = textOut;
      if (bulkTools.length) firstDelta.tool_calls = bulkTools;
      const id = obj.id || ("chatcmpl-proxy-bulk-" + Date.now().toString(36));
      const model = obj.model || "proxy-bulk";
      const created = obj.created || Math.floor(Date.now() / 1000);
      const finish = choice.finish_reason || "stop";
      const lines = [
        Buffer.from(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: firstDelta, finish_reason: null }] })}\n`, "utf8"),
        Buffer.from(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n`, "utf8"),
        Buffer.from("data: [DONE]\n", "utf8"),
      ];
      return lines;
    }
    // v16.26: per-model output-ceiling + reasoning mapping (effective upstream model, post-rewrite).
    function applyModelCeilings(parsed, opts) {
      try {
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        const leg = (opts && opts.leg) || "generic";
        const m = String(parsed.model || "");
        const reasoningRequested = Boolean(parsed.reasoning || parsed.reasoning_effort);
        const isResponses = Array.isArray(parsed.input);
        const isChat = Array.isArray(parsed.messages);
        let ceiling = null;
        let reasoning = null;
        let matched = false;
        if (/deepseek/i.test(m) && /v4\.1|flash/i.test(m)) {
          matched = true; ceiling = 384000;
          if (reasoningRequested) { parsed.reasoning_effort = "high"; reasoning = "high"; }
        } else if (/glm-5\.3/i.test(m) || (/glm/i.test(m) && /flash/i.test(m))) {
          matched = true; ceiling = 128000;
          if (reasoningRequested) { parsed.reasoning_effort = "max"; reasoning = "max"; }
        } else if (/luna|gpt-5\.6/i.test(m)) {
          matched = true; ceiling = 128000;
          if (reasoningRequested) { parsed.reasoning = Object.assign({}, parsed.reasoning, { effort: "max" }); reasoning = "max"; }
        }
        if (!matched) return null;
        if (ceiling != null) {
          if (isResponses && parsed.max_output_tokens == null) parsed.max_output_tokens = ceiling;
          else if (isChat && !isResponses && parsed.max_tokens == null) parsed.max_tokens = ceiling;
          else if (!isResponses && !isChat && parsed.max_output_tokens == null) parsed.max_output_tokens = ceiling;
        }
        try { lastReasoningApplied = { model: m, reasoning, ceiling, at: new Date().toISOString(), leg }; } catch {}
        return { model: m, reasoning, ceiling, leg };
      } catch { return null; }
    }
        function writeResponsesError(res, msg) {
      try {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "tinyproxy: " + msg, type: "proxy_error" } }));
      } catch {}
    }
    // -----------------------------------------------------------------------

    let sleevCache = false;
    let sleevLastCheck = 0;
    let sleevInflight = null;

    // ---- nudge filter + context meter (A/B) -------------------------------
    const contextMeter = { model: null, estTokens: null, limitContext: null, fillPct: null, stripped: 0, updatedAt: null, _lastSig: null };
    const MODELS_DEV_PATH = "C:\\Users\\User\\AppData\\Local\\sleev\\models.dev.json";
    let _modelsDevCache = { catalog: null, mtimeMs: 0 };
    function loadModelsDev() {
      try {
        const st = fs.statSync(MODELS_DEV_PATH);
        if (_modelsDevCache.catalog && _modelsDevCache.mtimeMs === st.mtimeMs) return _modelsDevCache.catalog;
        const catalog = JSON.parse(fs.readFileSync(MODELS_DEV_PATH, "utf8"));
        _modelsDevCache = { catalog, mtimeMs: st.mtimeMs };
        return catalog;
      } catch { return null; }
    }
    function lookupContextLimit(model) {
      try {
        if (typeof model !== "string" || !model) return null;
        let m = model;
        const hash = m.indexOf("#");
        if (hash >= 0) m = m.slice(0, hash);
        m = m.trim();
        if (!m) return null;
        const ml = m.toLowerCase();
        for (const p of ["hypercharm/"]) {
          if (ml.startsWith(p)) { m = m.slice(p.length); break; }
        }
        const catalog = loadModelsDev();
        if (!catalog || typeof catalog !== "object") return null;
        const names = Object.keys(catalog);
        const ctxOf = (n) => {
          try {
            const raw = n && typeof n === "object" && n.limit && typeof n.limit === "object" ? n.limit.context : undefined;
            if (raw == null) return null;
            const v = Number(raw);
            return Number.isFinite(v) ? v : null;
          } catch { return null; }
        };
        const modelsOf = (p) => (p && typeof p === "object" && p.models && typeof p.models === "object") ? p.models : null;
        if (catalog[m] && typeof catalog[m] === "object") {
          const c = ctxOf(catalog[m]);
          if (c != null) return c;
        }
        const mLow = m.toLowerCase();
        for (const k of names) {
          if (k.toLowerCase() === mLow && catalog[k] && typeof catalog[k] === "object") {
            const c = ctxOf(catalog[k]);
            if (c != null) return c;
          }
        }
        for (const k of names) {
          const kl = k.toLowerCase();
          if (kl === "hypercharm") continue;
          const models = modelsOf(catalog[k]);
          if (!models) continue;
          if (models[m] && typeof models[m] === "object") {
            const c = ctxOf(models[m]);
            if (c != null) return c;
          }
          const slash = m.indexOf("/");
          if (slash > 0 && m.slice(0, slash).toLowerCase() === kl) {
            const rest = m.slice(slash + 1);
            if (models[rest] && typeof models[rest] === "object") {
              const c = ctxOf(models[rest]);
              if (c != null) return c;
            }
          }
        }
        for (const k of names) {
          const kl = k.toLowerCase();
          if (kl === "hypercharm") continue;
          const models = modelsOf(catalog[k]);
          if (!models) continue;
          for (const id of Object.keys(models)) {
            if (id.toLowerCase() === mLow && models[id] && typeof models[id] === "object") {
              const c = ctxOf(models[id]);
              if (c != null) return c;
            }
          }
          const slash = m.indexOf("/");
          if (slash > 0 && m.slice(0, slash).toLowerCase() === kl) {
            const restLow = m.slice(slash + 1).toLowerCase();
            for (const id of Object.keys(models)) {
              if (id.toLowerCase() === restLow && models[id] && typeof models[id] === "object") {
                const c = ctxOf(models[id]);
                if (c != null) return c;
              }
            }
          }
        }
        return null;
      } catch { return null; }
    }
    function estimateRequestTokens(body) {
      try {
        if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return 0;
        let chars = 0;
        let count = 0;
        for (const msg of body.messages) {
          if (!msg || typeof msg !== "object") continue;
          count++;
          const c = msg.content;
          if (typeof c === "string") chars += c.length;
          else if (Array.isArray(c)) {
            for (const part of c) {
              if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") chars += part.text.length;
            }
          }
        }
        return Math.ceil(chars / 4) + 4 * count;
      } catch { return 0; }
    }
    // v16.5: re-applied v16.4 echo stripper
    const NUDGE_SPAN_RE = /<(?:sle[a-z-]*-)?(system-(?:reminder|information))[^>]*>[\s\S]*?<\/(?:sle[a-z-]*-)?\1>/g;
    const SLEEVE_ID_RE = /<(?:sle[a-z-]*-)?sleeve-id-[^>]*>([\s\S]*?)<\/(?:sle[a-z-]*-)?sleeve-id-[^>]*>/g;
    // Strips ALL reminder/information spans (not just "Context emergency") and unwraps
    // sleeve-id wrappers. Never throws. Returns { text, stripped } where stripped > 0
    // means the string was modified (callers use it as the drop/trim flag).
    function stripNudgeText(text) {
      if (typeof text !== "string" || text.indexOf("<") < 0) return { text, stripped: 0 };
      let stripped = 0;
      // 1) strip reminder spans FIRST (a reminder may sit inside an id wrap)
      let out = text.replace(NUDGE_SPAN_RE, () => { stripped++; return ""; });
      // 2) unwrap sleeve-id tags, looped to stability (idempotent; capped to avoid growth)
      for (let i = 0; i < 5; i++) {
        const next = out.replace(SLEEVE_ID_RE, "$1");
        if (next === out) break;
        out = next;
      }
      if (out === text) return { text, stripped: 0 };
      return { text: out, stripped: stripped > 0 ? stripped : 1 };
    }
    // v16.5: spec-named echo-stripper helpers (pure, never throw; wrap the shared span regexes above).
    function sanitizeText(str) {
      try {
        if (typeof str !== "string") return str;
        let out = str;
        for (let i = 0; i < 5; i++) {
          const next = out.replace(SLEEVE_ID_RE, "$1");
          if (next === out) break;
          out = next;
        }
        out = out.replace(NUDGE_SPAN_RE, "");
        return out;
      } catch { return str; }
    }
    function stripCount(str) {
      try {
        if (typeof str !== "string" || str.indexOf("<") < 0) return 0;
        let n = 0;
        const a = new RegExp(NUDGE_SPAN_RE.source, "g");
        const b = new RegExp(SLEEVE_ID_RE.source, "g");
        let m;
        while ((m = a.exec(str)) !== null) n++;
        while ((m = b.exec(str)) !== null) n++;
        return n;
      } catch { return 0; }
    }
    // Sanitizes a chat body's messages[] in place (string content + text-part arrays only).
    // Never throws; only message content is touched (never reasoning_content/tool_calls).
    function sanitizeChatMessages(parsed) {
      try {
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.messages)) return parsed;
        for (const msg of parsed.messages) {
          if (!msg || typeof msg !== "object") continue;
          const mc = msg.content;
          if (typeof mc === "string") {
            const r = stripNudgeText(mc);
            if (r.stripped > 0) msg.content = r.text.replace(/\s+$/, "");
          } else if (Array.isArray(mc)) {
            for (const part of mc) {
              if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
                const r = stripNudgeText(part.text);
                if (r.stripped > 0) part.text = r.text.replace(/\s+$/, "");
              }
            }
          }
        }
        return parsed;
      } catch { return parsed; }
    }
    // Sanitizes a Responses-API body in place (instructions + input string / input_text parts).
    function sanitizeResponsesText(body) {
      try {
        if (!body || typeof body !== "object") return body;
        if (typeof body.instructions === "string") {
          const r = stripNudgeText(body.instructions);
          if (r.stripped > 0) body.instructions = r.text.replace(/\s+$/, "");
        }
        const input = body.input;
        if (typeof input === "string") {
          const r = stripNudgeText(input);
          if (r.stripped > 0) body.input = r.text.replace(/\s+$/, "");
        } else if (Array.isArray(input)) {
          for (const item of input) {
            if (!item || typeof item !== "object") continue;
            if (typeof item.content === "string") {
              const r = stripNudgeText(item.content);
              if (r.stripped > 0) item.content = r.text.replace(/\s+$/, "");
            } else if (Array.isArray(item.content)) {
              for (const p of item.content) {
                if (p && typeof p === "object" && (p.type === "input_text" || p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
                  const r = stripNudgeText(p.text);
                  if (r.stripped > 0) p.text = r.text.replace(/\s+$/, "");
                }
              }
            }
          }
        }
        return body;
      } catch { return body; }
    }

    // Awaited gateway probe with singleflight: concurrent requests share one
    // in-flight probe; result cached 5s. Never fire-and-forget â€” a stale
    // false routes traffic direct-to-hyper where chat bodies die.
    function checkSleev() {
      if (Date.now() - sleevLastCheck < SLEEV_TTL_MS) return Promise.resolve(sleevCache);
      if (sleevInflight) return sleevInflight;
      sleevLastCheck = Date.now();
      sleevInflight = new Promise((resolve) => {
        let done = false;
        const finish = (v) => { if (!done) { done = true; sleevCache = v; sleevInflight = null; resolve(v); } };
        const timer = setTimeout(() => finish(sleevCache), 800);
        try {
          const req = httpRequest(`${SLEEV_BASE}/health`, { method: "GET", timeout: 700 }, (res) => {
            clearTimeout(timer);
            finish(true); // any HTTP response = gateway alive (it 400s without harness headers)
            res.resume();
          });
          req.on("error", () => { clearTimeout(timer); finish(false); });
          req.on("timeout", () => { try { req.destroy(); } catch {} clearTimeout(timer); finish(false); });
          req.end();
        } catch { clearTimeout(timer); finish(false); }
      });
      return sleevInflight;
    }

    function collect(req) {
      return new Promise((resolve, reject) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => resolve(chunks.length ? Buffer.concat(chunks) : null));
        req.on("error", reject);
      });
    }

    const server = createServer();
    // Explicit 100-continue: clients sending `Expect: 100-continue`
    // (curl for bodies >1KB) stall forever if the interim response is not
    // sent promptly â€” answer immediately, then run the normal handler.
    const onRequest = async (req, res) => {
      let clientGone = false;
      try {
        const reqPath = req.url || "/";

        // Async socket errors (client aborts, RST races) must never surface as
        // unhandled 'error' events â€” that would take the whole service down.
        // NOTE: do NOT map req 'close' to clientGone â€” IncomingMessage emits
        // 'close' when the upload simply FINISHES (after 'end'), long before
        // any response is sent; treating it as an abort drops every successful
        // response (client hangs with zero bytes). Only res 'close' (response
        // torn down) and real errors mark the client gone (v14 fix).
        req.on("error", () => { clientGone = true; });
        res.on("error", (e) => { clientGone = true; console.error(`[tinyproxy] response socket error:`, e?.message || e); });
        res.on("close", () => { clientGone = true; });

        if (req.method === "GET" && reqPath.split("?")[0] === "/health") {
          checkSleev().catch(() => {});
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            status: "ok",
            rev: "v17.4",
            upstream: `${UPSTREAM}/v1`,
            inprocess: { agnes: true, zen: true, mimoCompatibility: true },
            sleev: sleevCache,
            pools: Object.fromEntries(
              [...POOLS.entries()].map(([k, p]) => [k, { size: p.keys.length, idx: p.index }])
            ),
            routes: Object.fromEntries(
              Object.entries(PROVIDERS).map(([name, p]) => [name, { base: p.base, models: p.models }])
            ),
             lastModel,
            lastReasoningApplied,
            lastZenRetryAfterSec,
            quotaLock: (() => { const l = readQuotaLock(); return { active: !!l, until: l ? l.until : null }; })(),
context: { model: contextMeter.model, estTokens: contextMeter.estTokens, limitContext: contextMeter.limitContext, fillPct: contextMeter.fillPct, stripped: contextMeter.stripped, updatedAt: contextMeter.updatedAt },
          }));
          return;
        }

        // v17.5: transparent plain-JSON passthrough for the model catalog.
        // Upstream /models needs no auth and returns application/json; it must
        // NOT enter the chat/SSE pipeline (no key guard, no bulkToSSE, no SSE framing).
        if (req.method === "GET" && reqPath.split("?")[0] === "/v1/models") {
          const modelsBase = ((req.headers[HDR_UPSTREAM] || "").trim() || `${UPSTREAM}/v1`).replace(/\/+$/, "");
          try {
            const mres = await fetch(`${modelsBase}/models`, {
              method: "GET",
              headers: { accept: "application/json" },
              signal: AbortSignal.timeout(30000),
            });
            const mbody = Buffer.from(await mres.arrayBuffer());
            if (!res.headersSent) {
              res.writeHead(mres.status, { "content-type": mres.headers.get("content-type") || "application/json" });
              res.end(mbody);
            }
          } catch (e) {
            if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
            try { res.end(JSON.stringify({ error: { message: `tinyproxy: /v1/models upstream error: ${e?.message || String(e)}`, type: "proxy_error" } })); } catch {}
          }
          return;
        }

        let raw = await collect(req);
        const reqPathOnly = reqPath.split("?")[0];
        // v16.8: named key pool via custom header x-tinyproxy-key-ocgo-N
        // (opencode zen GO leg). Numbered slots form a rotation pool;
        // stripped before forwarding.
        const ocgoKeySlots = [];
        for (const hk of Object.keys(req.headers)) {
          const hv = String(req.headers[hk] || "").trim();
          if (!hv) continue;
          const mk = /^x-tinyproxy-key-ocgo-(\d+)$/i.exec(hk);
          if (mk) ocgoKeySlots.push([parseInt(mk[1], 10), hv]);
        }
        ocgoKeySlots.sort((a, b) => a[0] - b[0]);
        const ocgoKeyList = ocgoKeySlots.map((e) => e[1]);
        let preferFirstKey = false;
        for (const hk of Object.keys(req.headers)) {
          if (hk.toLowerCase() === "x-tinyproxy-prefer-first-key" && String(req.headers[hk] || "").toLowerCase() === "true") {
            preferFirstKey = true;
            break;
          }
        }

        // Generic in-process dispatch. The shared bridge owns route recognition;
        // tinyproxy contributes only HTTP body collection, callback/backpressure
        // adaptation, and its existing Retry-After/lock duties.
        const bridgeClientAbort = new AbortController();
        const bridgePayload = {
          model: extractModel(raw),
          raw: raw ? raw.toString("utf8") : "",
          path: reqPathOnly,
          inHeaders: req.headers,
           keys: ocgoKeyList.length ? ocgoKeyList : parsePool(req.headers.authorization),
          freeKeys: [BRIDGE_FREE_KEY],
          preferFirstKey,
          signal: bridgeClientAbort.signal,
          onHeaders: async (status, headers) => {
            if (clientGone || res.destroyed || res.writableEnded || res.headersSent) throw new Error("client unavailable before bridge headers");
            res.writeHead(status, headers || {});
          },
          onChunk: async (chunk) => {
            if (clientGone || res.destroyed || res.writableEnded) throw new Error("client aborted during bridge stream");
            if (!res.write(chunk)) {
              await new Promise((resolve, reject) => {
                let settled = false;
                const done = (ok, err) => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  res.removeListener("drain", onDrain);
                  res.removeListener("close", onClose);
                  ok ? resolve() : reject(err || new Error("client closed during bridge backpressure"));
                };
                const onDrain = () => done(true);
                const onClose = () => done(false, new Error("client closed during bridge backpressure"));
                const timer = setTimeout(() => done(false, new Error("bridge backpressure timeout")), INPROCESS_BRIDGE_TIMEOUT_MS);
                if (timer.unref) timer.unref();
                res.once("drain", onDrain);
                res.once("close", onClose);
              });
            }
          },
          onEnd: async () => { if (!res.writableEnded && !res.destroyed) res.end(); },
          onAbort: (reason) => { try { bridgeClientAbort.abort(reason); } catch {} },
        };
        try { res.once("close", () => { if (!res.writableEnded) bridgeClientAbort.abort(new Error("client aborted")); }); } catch {}
         let bridgeResult = { handled: false };
         try {
           if (zenBridge.ownsModel(bridgePayload.model)) bridgeResult = await zenBridge.handle(bridgePayload);
         } catch (error) {
           if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
           if (!res.writableEnded && !res.destroyed) res.end(JSON.stringify({ error: { code: "bridge_error", message: error?.message || "bridge request failed" } }));
           return;
         }
        if (bridgeResult && bridgeResult.handled) {
          const quotaEvents = Array.isArray(bridgeResult.quotaEvents) ? bridgeResult.quotaEvents : [];
          for (const event of quotaEvents) {
            if (!event || (event.status !== 429 && event.status !== 402)) continue;
            const parsed = parseRetryAfterSeconds(event.retryAfter);
            if (parsed != null) lastZenRetryAfterSec = parsed;
            void 0;
            writeQuotaLock("429 free usage exceed", lastZenRetryAfterSec);
          }
          if (!res.writableEnded && !res.destroyed) res.end();
          return;
        }

        const upstreamPath = reqPath;
        const route = resolveRoute(extractModel(raw));
        const useSleev = await checkSleev();

        // Clean forwarded headers â€” strip hop-by-hop
        const headers = { ...req.headers }; headers["x-opencode-request"] ??= "req_" + randomBytes(16).toString("hex");
        for (const h of ["host", "content-length", "transfer-encoding", "connection", "keep-alive"]) {
          delete headers[h];
        }

        // Header-driven routing (v15): opencode.json provider entries steer
        // per request. Never forward routing metadata upstream.
        const hdrUpstream = (headers[HDR_UPSTREAM] || "").trim();
        const preferFirst = (headers[HDR_FIRST_KEY] || "").toLowerCase() === "true";
        delete headers[HDR_UPSTREAM];
        delete headers[HDR_FIRST_KEY];
        // v16.8: named key headers are proxy metadata â€” never forward upstream.
        for (const hk of Object.keys(headers)) {
          if (/^x-tinyproxy-(?:key-ocgo-\d+|inprocess)$/i.test(hk)) delete headers[hk];
        }
        safeCorrelationHeaders(req.headers, headers);

         // Effective upstream: explicit header wins, else table base, else null
         // (default hyper path). Header value already includes /v1 (it doubles
         // as the sleeve-base-url).
         const effUpstream = hdrUpstream || (route ? route.provider.base : null);
        // Key pool identity follows the effective upstream (falls back to the
        // default hyper upstream so unrouted models pool sanely too).
        const poolId = effUpstream || `${UPSTREAM}/v1`;
        // v16.12: keys come from the request's own Authorization header.
        const keyPool = parsePool(headers["authorization"]);
        const pool = keyPool.length ? poolFor(poolId, keyPool) : null;
        // Sticky-first rotation only with the flag; otherwise first key only.
        const rotate = preferFirst && !!pool && pool.keys.length > 1;
        let curIdx = pool ? pickKey(pool, Date.now()) : -1;
        const applyKey = (h) => {
          if (pool && curIdx >= 0) h["authorization"] = `Bearer ${pool.keys[curIdx]}`;
        };
        applyKey(headers);
        // v16.21: after key selection, VERIFY the outgoing Authorization is a
        // single non-empty token. Cases caught inline in testing 2026-09-18:
        // empty Bearer and doubled "Bearer Bearer <key>" both produce hyper
        // 401 "invalid token: token contains an invalid number of segments".
        // A doubled prefix means the pool entry itself kept a "Bearer " prefix
        // (config or vault header included it); strip it. An empty result
        // means no usable key â€” fail fast with a clear 502 instead of sending
        // a malformed header upstream and surfacing a cryptic 401.
        try {
          const _auth = headers["authorization"];
          // v16.21b: missing header entirely (curl drops empty -H values;
          // some clients omit auth) is the same failure as empty Bearer â€”
          // hyper 401s "invalid number of segments" either way.
          if (typeof _auth !== "string" || !_auth.trim()) {
            if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
            try { res.end(JSON.stringify({ error: { message: "tinyproxy: no usable API key for upstream (missing or empty Authorization)", type: "proxy_error" } })); } catch {}
            return;
          }
          let _tok = _auth.replace(/^\s*Bearer\s+/i, "").trim();
          _tok = _tok.replace(/^\s*Bearer\s+/i, "").trim();
          // v16.22: strip ALL internal whitespace (multiline/wrapped paste â€”
          // hyper 401s "invalid number of segments" on truncated tokens) and
          // reject literal placeholders ("null"/"undefined"/etc. are never keys).
          _tok = _tok.replace(/\s+/g, "");
          if (/^(null|undefined|nan|none|missing|empty|nil|-|tinyproxy-muse-local|tinyproxy-[a-z0-9._-]+|mimocode-local|mimocode-[a-z0-9._-]+)$/i.test(_tok)) {
            if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
            try { res.end(JSON.stringify({ error: { message: "tinyproxy: no usable API key for upstream (placeholder Authorization value)", type: "proxy_error" } })); } catch {}
            return;
          }
          if (!_tok) {
            if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
            try { res.end(JSON.stringify({ error: { message: "tinyproxy: no usable API key for upstream (empty Authorization after key selection)", type: "proxy_error" } })); } catch {}
            return;
          }
          headers["authorization"] = "Bearer " + _tok;
        } catch {}

        // Compute the upstream target + auth headers for this request.
        // effUpstream (header override or table base) doubles as the
        // sleeve-base-url when riding the gateway. Direct targets strip the
        // local /v1 mount (effUpstream already ends in /v1).
        const applyTarget = (headers, effUp, viaSleev, reqPath) => {
          if (effUp && viaSleev) {
            headers["sleeve-harness"] = "opencode";
            headers["sleeve-base-url"] = effUp;
            return `${SLEEV_BASE}${upstreamPath}`;
          }
          if (effUp && !viaSleev) {
            const suffix = upstreamPath.replace(/^\/v1(?=\/)/, "");
            return `${effUp}${suffix}`;
          }
          if (viaSleev) {
            headers["sleeve-harness"] = "opencode";
            headers["sleeve-base-url"] = `${UPSTREAM}/v1`; // gateway strips leading /v1 from req path, so base MUST include it
            return `${SLEEV_BASE}${upstreamPath}`;
          }
          return `${UPSTREAM}${upstreamPath}`;
        };

        let viaSleev = useSleev;
        let targetURL = applyTarget(headers, effUpstream, viaSleev, upstreamPath);

        // Build the (possibly model-rewritten) body for an attempt.
        // Includes the agnes max_tokens floor (ported from agnes-proxy):
        // agnes upstreams reject tiny/absent max_tokens.
        const bodyBufOf = (rawBody, r) => {
          if (!rawBody || !rawBody.length || req.method === "GET" || req.method === "HEAD") return undefined;
          try {
            const parsed = JSON.parse(rawBody.toString("utf8"));
            // v16.5: echo stripper on the chat relay path (sanitize BEFORE stringify/send upstream).
            try { if (parsed && Array.isArray(parsed.messages)) sanitizeChatMessages(parsed); } catch {}
            if (r && parsed.model !== r.upstreamModel) parsed.model = r.upstreamModel;
            try { applyModelCeilings(parsed, { leg: "generic" }); } catch {}
            const model = (parsed.model || "");
            if (/^agnes/i.test(model) || (effUpstream && /agnes-ai\.com/i.test(effUpstream))) {
              const MIN = parseInt(process.env.AGNES_MIN_MAX_TOKENS || "16384", 10);
              const mt = parsed.max_tokens ?? parsed.max_completion_tokens;
              if (mt == null || mt <= 0 || mt < MIN) {
                parsed.max_tokens = Math.min(Math.max(mt || 0, MIN), 65536);
                delete parsed.max_completion_tokens;
              }
            }
            if (Array.isArray(parsed.tools) && parsed.tools.length > 0 && !parsed.tool_choice) {
              if (model.toLowerCase().startsWith("agnes")) parsed.tool_choice = "required";
            }
            // ---- nudge filter + context meter (A/B): never throws ----
            try {
              let stripped = 0;
              if (Array.isArray(parsed.messages)) {
                const kept = [];
                for (const msg of parsed.messages) {
                  if (!msg || typeof msg !== "object") { kept.push(msg); continue; }
                  let msgStripped = 0;
                  const mc = msg.content;
                  if (typeof mc === "string") {
                    const r = stripNudgeText(mc);
                    msgStripped = r.stripped;
                    msg.content = r.stripped > 0 ? r.text.replace(/\s+$/, "") : r.text;
                  } else if (Array.isArray(mc)) {
                    for (const part of mc) {
                      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
                        const r = stripNudgeText(part.text);
                        msgStripped += r.stripped;
                        if (r.stripped > 0) part.text = r.text.replace(/\s+$/, "");
                        else part.text = r.text;
                      }
                    }
                  }
                  stripped += msgStripped;
                  if (msg.role === "system" && msgStripped > 0) {
                    const cc = msg.content;
                    let empty = false;
                    if (typeof cc === "string") empty = cc.trim() === "";
                    else if (Array.isArray(cc)) empty = cc.length === 0 || cc.every((p) => p && typeof p === "object" && p.type === "text" && typeof p.text === "string" && p.text.trim() === "");
                    if (empty) continue;
                  }
                  kept.push(msg);
                }
                parsed.messages = kept;
              }
              const meterModel = (typeof parsed.model === "string") ? parsed.model : null;
              const est = estimateRequestTokens(parsed);
              let lim = null;
              try { lim = lookupContextLimit(meterModel); } catch { lim = null; }
              if (!Number.isFinite(lim)) lim = null;
              const fill = (lim && lim > 0) ? (Math.round((est / lim) * 1000) / 10) : null;
              contextMeter.model = meterModel;
              contextMeter.estTokens = est;
              contextMeter.limitContext = lim;
              contextMeter.fillPct = fill;
              contextMeter.stripped = stripped;
              contextMeter.updatedAt = new Date().toISOString();
              const sig = `${meterModel}|${est}|${stripped}`;
              if (contextMeter._lastSig !== sig) {
                contextMeter._lastSig = sig;
                console.log(`[tinyproxy] context: model=${meterModel} est=${est} tokens, limit=${lim}, fill=${fill}% , stripped=${stripped} reminder block(s)`);
              }
            } catch {}
            return Buffer.from(JSON.stringify(parsed));
          } catch {}
          return Buffer.from(rawBody);
        };

        // Rebuild init per attempt: reusing a fetch RequestInit whose body was
        // already consumed by a failed attempt can resend empty/garbled bodies.
        const buildInit = () => {
          const h = { ...headers };
          applyKey(h);
          const i = { method: req.method, headers: h, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) };
          const bb = bodyBufOf(raw, route);
          if (bb) {
            i.body = bb;
            i.duplex = "half";
          }
          return i;
        };

        // Pre-commit retry: client headers are NOT sent until the first
        // valid SSE data line arrives from upstream. Fast failures
        // (refused/reset, non-200, empty EOF, 120s without data) are
        // retried transparently with a fresh connection. Once committed
        // we stream through (retry-after-partial-send is impossible).
        const MAX_ATTEMPTS = 3;
        const COMMIT_TIMEOUT_MS = 600000;
        const COMMIT_FIRST_BYTE_MS = 120000;   // v16.6: slow reasoning first bytes (glm-5.3) must not 504
         const HEADERS_TIMEOUT_MS = 30000;     // v16.5: non-zen connect+headers bound
         const STREAM_IDLE_MS = 300000;        // v16.6: mid-stream idle watchdog (was 90s, cut long generations)
        let committed = null;
        let mainCtrl = null;
        let commitTimedOut = false;
        let preCommitDeadlineExceeded = false;
        let commitDeadlineExceeded = false;
        const deadline = Date.now() + COMMIT_TIMEOUT_MS;
        let idleTimer = null;
        const resetIdle = () => { if (idleTimer) clearTimeout(idleTimer); idleTimer = setTimeout(() => { try { (committed && committed.ctrl ? committed.ctrl : mainCtrl)?.abort(new Error("upstream idle timeout")); } catch {} }, STREAM_IDLE_MS); };
        let lastStatus = 0;
        let lastErrBody = "";
        let lastErr = null;
        let init = buildInit();
        for (let attempt = 1; attempt <= MAX_ATTEMPTS && !committed; attempt++) {
          let up = null;
          try {
            if (deadline - Date.now() <= 0 && !committed) { commitDeadlineExceeded = true; preCommitDeadlineExceeded = true; console.error("[tinyproxy] pre-commit deadline exceeded"); break; }
            // Rescue: if a request keeps failing through the gateway (base
            // not permitted, auth mangled, model unresolvable), spend the
            // final attempt going direct. Covers provider routes AND the
            // default hyper path (sleev outages must not take down glm).
            if (attempt === MAX_ATTEMPTS && viaSleev) {
              viaSleev = false;
              delete headers["sleeve-harness"];
              delete headers["sleeve-base-url"];
              targetURL = applyTarget(headers, effUpstream, viaSleev, upstreamPath);
              console.log(`[tinyproxy] final attempt direct: ${targetURL}`);
            }
            init = buildInit();
            const ctrl = new AbortController();
            mainCtrl = ctrl;
            init.signal = (typeof AbortSignal.any === "function" ? AbortSignal.any([ctrl.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]) : ctrl.signal);
            const headersTimer = setTimeout(() => { try { ctrl.abort(new Error("upstream headers timeout")); } catch {} }, HEADERS_TIMEOUT_MS);
            try { up = await fetch(targetURL, init); } finally { clearTimeout(headersTimer); }
            if (up.status !== 200) {
              lastStatus = up.status;
              lastErrBody = up.body ? await up.text().catch(() => "") : "";
              try { await up.body?.cancel?.(); } catch {}
              // v16.22: safe 401 fingerprint â€” NEVER log the secret. Length +
              // structure only, so the next "invalid number of segments" can be
              // traced to the right leg/key-pool without leaking credentials.
              if (up.status === 401) {
                try {
                  const _sent = String(headers["authorization"] || "");
                  const _bare = _sent.replace(/^\s*Bearer\s+/i, "");
                  const _dots = (_bare.match(/\./g) || []).length;
                  console.error(`[tinyproxy] upstream 401 auth-fingerprint pool=${poolId} route=${route ? route.upstreamModel : "default-hyper"} target=${targetURL} tokLen=${_bare.length} prefix=${_bare.slice(0, 8)} dots=${_dots} hasSpace=${/\s/.test(_bare)} hasComma=${_bare.includes(",")} dblBearer=${/^Bearer\s+/i.test(_bare)}`);
                } catch {}
              }
              // Sticky-first failover: on auth/rate errors rotate to the next
              // healthy pool key (30s cooldown on the failed one) and retry.
              if ((up.status === 429 || up.status === 401 || up.status === 403) && rotate && pool.keys.length > 1) {
                coolKey(pool, curIdx);
                curIdx = pickKey(pool, Date.now());
                headers["authorization"] = `Bearer ${pool.keys[curIdx]}`;
                console.log(`[tinyproxy] key rotate pool=${poolId} idx=${curIdx}`);
              }
               // Target quota fallback is handled by the bridge before generic relay.
               continue;
            }
            if (!up.body) continue;
            // Bulk-JSON short-circuit (v13): hyper sometimes answers
            // stream:true with ONE complete chat.completion JSON object
            // (typical on prompt-cache hits) instead of SSE. It arrives as
            // application/json â€” waiting for `data:` lines would hang until
            // the commit deadline. Convert to SSE and commit immediately.
            const upCtype = (up.headers.get("content-type") || "").toLowerCase();
            if (!upCtype.includes("text/event-stream")) {
              const full = await up.text().catch(() => "");
              const conv = bulkToSSE(full);
              if (conv) { committed = { bulk: conv }; break; }
              // Not a convertible completion â€” treat as dead attempt.
              lastErrBody = full.substring(0, 200);
              continue;
            }
            const reader = up.body.getReader();
            const fixer = new SseToolCallFix();
            const head = [];
            let ok = false;
            if (deadline - Date.now() <= 0) { commitDeadlineExceeded = true; preCommitDeadlineExceeded = true; try { ctrl.abort(); } catch {} console.error("[tinyproxy] pre-commit deadline exceeded"); try { await reader.cancel(); } catch {} break; }
            const commitTimer = setTimeout(() => { commitTimedOut = true; try { ctrl.abort(new Error("pre-commit first-byte timeout")); } catch {} }, COMMIT_FIRST_BYTE_MS);
            while (Date.now() < deadline) {
              let rd;
              resetIdle();
              const msLeft = deadline - Date.now();
              if (msLeft <= 0) { commitDeadlineExceeded = true; preCommitDeadlineExceeded = true; try { ctrl.abort(); } catch {} console.error("[tinyproxy] pre-commit deadline exceeded"); break; }
              const bound = Math.min(msLeft, IDLE_TIMEOUT_MS);
              try { rd = await readWithIdle(reader, ctrl, bound); } catch (e) { if (Date.now() >= deadline) { commitDeadlineExceeded = true; preCommitDeadlineExceeded = true; try { ctrl.abort(); } catch {} console.error("[tinyproxy] pre-commit deadline exceeded"); break; } break; }
              if (rd.done) { clearTimeout(commitTimer); break; } // EOF before any data â€” dead attempt
              const { value } = rd;
              const { lines } = fixer.processChunk(value);
              // Consume the WHOLE commit chunk into head. Upstreams often batch
              // several SSE events (role delta + first content deltas) into one
              // network chunk; breaking at the first "data:" line discarded the
              // rest of that chunk and the response began mid-word
              // ("riting" instead of "Writing"). Commit on the flag, replay all.
              for (const line of lines) {
                head.push(line);
                const t = line.toString("utf8");
                if (t.startsWith("data:") || t.includes("[DONE]")) ok = true;
              }
              if (ok) { clearTimeout(commitTimer); break; }
            }
            if (ok) { committed = { reader, fixer, head, ctrl }; break; }
            clearTimeout(commitTimer);
            if (idleTimer) clearTimeout(idleTimer);
            try { await reader.cancel(); } catch {}
            if (commitDeadlineExceeded || preCommitDeadlineExceeded || Date.now() >= deadline) { commitDeadlineExceeded = true; preCommitDeadlineExceeded = true; break; }
            if (attempt < MAX_ATTEMPTS) console.log(`[tinyproxy] no SSE data (attempt ${attempt}/${MAX_ATTEMPTS}), retrying`);
          } catch (e) { lastErr = e; if (Date.now() >= deadline && !committed) { commitDeadlineExceeded = true; preCommitDeadlineExceeded = true; console.error("[tinyproxy] pre-commit deadline exceeded"); } try { if (viaSleev) { sleevCache = false; sleevLastCheck = 0; } } catch {} }
        }
        if (idleTimer) clearTimeout(idleTimer);
        if ((preCommitDeadlineExceeded || commitDeadlineExceeded || Date.now() >= deadline) && !committed && !res.headersSent) { try { mainCtrl && mainCtrl.abort(); } catch {} console.error("[tinyproxy] pre-commit deadline exceeded"); res.writeHead(504, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "upstream commit timeout" } })); return; }
        if (commitTimedOut && !committed && !res.headersSent) { res.writeHead(504, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { type: "proxy_timeout", message: "upstream produced no SSE data within " + COMMIT_FIRST_BYTE_MS + "ms" } })); return; }
        const respTx = null; // target protocol translation is bridge-owned
        const responsesWire = false;
        let responsesTerminated = false;
        const typedResponsesFrame = (p) => { try { const o = JSON.parse(p); return !!o && typeof o === "object" && typeof o.type === "string"; } catch { return false; } };
        const convertChatChunkToResponses = (pp) => {
          try {
            const o = JSON.parse(pp);
            if (!o || typeof o !== "object" || !Array.isArray(o.choices) || !o.choices.length) return null;
            const c0 = o.choices[0];
            if (!c0 || typeof c0 !== "object") return null;
            const d = c0.delta;
            if (d && typeof d === "object" && typeof d.content === "string" && d.content !== "") {
              const _o = { type: "response.output_text.delta", delta: d.content, item_id: "msg_proxy0", output_index: 0, content_index: 0 };
              return Buffer.from("event: response.output_text.delta\ndata: " + JSON.stringify(_o) + "\n\n", "utf8");
            }
            if (c0.finish_reason !== undefined && c0.finish_reason !== null) {
              if (responsesTerminated) return null;
              responsesTerminated = true;
              const _c = { type: "response.completed", response: { id: "resp_proxy", object: "response", created_at: Math.floor(Date.now() / 1000), status: "completed", model: "proxy-model", output: [], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } };
              return Buffer.from("event: response.completed\ndata: " + JSON.stringify(_c) + "\n\n", "utf8");
            }
            return null;
          } catch { return null; }
        };
        if (!committed) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const msg = lastStatus
            ? `Upstream ${lastStatus}: ${lastErrBody.substring(0, 200)}`
            : `Upstream gave no SSE data after ${MAX_ATTEMPTS} attempts: ${lastErr?.message || "empty stream"}`;
          if (responsesWire) {
            const failBody = { type: "response.failed", response: { id: "resp_" + Math.random().toString(16).slice(2).padEnd(16, "0").slice(0, 16), object: "response", created_at: Math.floor(Date.now() / 1000), status: "failed", model: "proxy-model", error: { code: "proxy_error", message: msg, type: "proxy_error" } } };
            res.write(`event: response.failed\ndata: ${JSON.stringify(failBody)}\n\n`);
            res.end();
          } else {
            res.end(`data: ${JSON.stringify({ error: { message: msg, type: "proxy_error" } })}\n\ndata: [DONE]\n\n`);
          }
          return;
        }

        res.writeHead(200, { "content-type": "text/event-stream" });
        // Bulk-JSON commit: pre-built SSE lines, no live reader/fixer.
        if (committed.bulk) {
          for (const line of committed.bulk) {
            const text = line.toString("utf8");
            if (false) {
              for (const f of respTx.feed(text.endsWith("\n") ? text : text + "\n")) {
                if (clientGone || res.destroyed) break;
                if (responsesWire) { try { const _ft = f.toString("utf8").trim(); if (_ft.startsWith("data:")) { const _pp = _ft.slice(5).trim(); if (_pp && _pp !== "[DONE]" && !typedResponsesFrame(_pp)) { const _cv = convertChatChunkToResponses(_pp); if (_cv) res.write(_cv); continue; } } } catch {} }
                if (!res.write(f)) {
                  await new Promise((r) => { res.once("drain", r); res.once("close", r); });
                }
              }
             } else if (!res.write(text.endsWith("\n\n") ? line : Buffer.concat([line, Buffer.from("\n")]))) {
               await new Promise((r) => { res.once("drain", r); res.once("close", r); });
             }
            if (clientGone || res.destroyed) break;
          }
          if (false && !clientGone && !res.destroyed) {
            try { for (const f of respTx.finish()) { if (responsesWire) { try { const _ft = f.toString("utf8").trim(); if (_ft.startsWith("data:")) { const _pp = _ft.slice(5).trim(); if (_pp && _pp !== "[DONE]" && !typedResponsesFrame(_pp)) { const _cv = convertChatChunkToResponses(_pp); if (_cv) res.write(_cv); continue; } } } catch {} } res.write(f); } } catch {}
          }
          try { res.end(); } catch {}
          return;
        }
        const reader = committed.reader;
        const fixer = committed.fixer;
        const commitCtrl = committed.ctrl || null;
        if (commitCtrl) mainCtrl = commitCtrl;
        let sawDone = false;
        // ===== BEGIN v16.10 absorb-late-content (plugin port of https://github.com/anomalyco/opencode/pull/49167) =====
        // Some providers (SenseNova, NVIDIA, z-ai/glm-5.3-flash) send trailing
        // content/reasoning/tool-call chunks AFTER the finish_reason chunk, and
        // core's parser fails the whole step on them ("received content after
        // the finish reason"). The PR fixes core's parser; until it merges, the
        // relay ports the same semantics: the first pure-terminal finish chunk
        // (finish_reason stop/tool_calls, no content/tool deltas) is HELD, late
        // payload flows first, and the held finish is released at [DONE]/EOF â€”
        // so core sees finish exactly once, at stream end. SseToolCallFix
        // already backfills late tool-call id/name, so late calls survive.
        // Filtered finishes (length/content_filter/...) are NOT held (old
        // behavior kept); zen/translator legs are NOT held (different protocol).
        // Frame contract: every released frame still goes through frameOf(),
        // so blank-line SSE separators hold on the reordered stream too.
        // --- DELETE THIS WHOLE BLOCK IF PR #49167 MERGES ---
        // Core will then absorb late chunks itself and this becomes dead
        // weight. Removable with it:
        //   1. heldFinish / deltaHasPayload() / isHoldableFinish() below
        //   2. the v16.10 hold-check in emitLine + the release sites ([DONE]
        //      branch, EOF tail, idle-timeout writer)
        //   3. makeFinishGuard() at plugin top-level (only after the zen legs
        //      stop using it: the `finishGuard.feed(payload)` skips in
        //      bridge-owned reasoning retry)
        // SseToolCallFix (sse-toolcall-fix.js) STAYS â€” pre-finish framing
        // repair, unrelated to post-finish absorption.
         let heldFinish = null;
         let clientFinishedSeen = false;
         const deltaHasPayload = (d) => {
          if (!d || typeof d !== "object") return false;
          if (typeof d.content === "string" && d.content.length > 0) return true;
          if (typeof d.text === "string" && d.text.length > 0) return true;
          if (typeof d.reasoning_content === "string" && d.reasoning_content.length > 0) return true;
          if (Array.isArray(d.tool_calls) && d.tool_calls.length > 0) return true;
          return false;
        };
        const isHoldableFinish = (obj) => {
          try {
            if (heldFinish !== null) return false;
            if (!obj || !Array.isArray(obj.choices) || obj.choices.length === 0) return false;
            let term = false;
            for (const c of obj.choices) {
              if (!c || typeof c !== "object") continue;
              if (deltaHasPayload(c.delta)) return false;
              if (c.finish_reason == null) continue;
              // v16.18: hold ALL pure-terminal finishes (stop/tool_calls AND
              // length/content_filter/...), not just stop/tool_calls. Core's
              // parser fails on content-after-finish for ANY finish reason;
              // the held finish is released at [DONE]/EOF so core sees it
              // exactly once, at stream end. Incomplete finishes remember
              // their kind so late tool_calls can be neutralized below.
              term = true;
            }
            return term;
          } catch { return false; }
        };
        // Absorb shim (kept for call-site shape): nothing is ever dropped.
        const shouldDropTrailing = (line) => false;
        // ===== END v16.10 absorb-late-content =====
        // Frame helper: SSE-spec blank-line event terminator
                 const frameOf = (line) => {
           const text = line.toString("utf8");
           return text.endsWith("\n\n") ? line : Buffer.concat([line, Buffer.from("\n")]);
         };
         const writeChatFrame = async (buf) => {
           let obj = null; try { const t = buf.toString("utf8").trim(); const p = t.startsWith("data:") ? t.slice(5).trim() : ""; if (p && p !== SSE_DONE_SENTINEL) obj = JSON.parse(p); } catch {}
           const choices = obj && Array.isArray(obj.choices) ? obj.choices : [];
           const payload = choices.some((c) => deltaHasPayload(c && c.delta));
           const finish = choices.some((c) => c && c.finish_reason != null);
           if (clientFinishedSeen && (payload || finish)) return true;
           if (finish) clientFinishedSeen = true;
           if (!res.write(frameOf(buf))) await new Promise((r) => { res.once("drain", r); res.once("close", r); });
           return !(clientGone || res.destroyed);
         };
         // Write one SSE line, injecting a synthesized finish chunk ahead of
        // [DONE] when the upstream omitted finish_reason for the whole stream.
const emitLine = async (line) => {
  if (shouldDropTrailing(line)) return true;
  try {
    const _t = line.toString("utf8");
    const _trim = _t.trim();
    if (_trim.startsWith("data:")) {
      const _payload = _trim.slice(5).trim();
      if (_payload && _payload !== "[DONE]" && _payload !== "[D" + "ONE]") {
        const _obj = JSON.parse(_payload);
        let _changed = false;
        if (_obj && Array.isArray(_obj.choices)) {
          for (const _c of _obj.choices) {
            const _d = _c && _c.delta;
            if (!_d || typeof _d !== "object") continue;
            // v16.18: finish already held (any kind) â€” neutralize late
            // tool_calls deltas (PR semantics: incomplete finishes drop
            // unconfirmed tools; confirmed stop/tool_calls finishes have
            // their args accumulated by core from the reordered stream).
            if (heldFinish !== null && Array.isArray(_d.tool_calls) && _d.tool_calls.length > 0) {
              const _hfr = (() => { try { return (JSON.parse(heldFinish.toString("utf8").slice(5).trim()).choices || [])[0]?.finish_reason; } catch { return null; } })();
              if (_hfr !== "stop" && _hfr !== "tool_calls") { _d.tool_calls = []; _changed = true; continue; }
            }
            if (typeof _d.content === "string" && _d.content.indexOf("<") >= 0) {
              const _r = stripNudgeText(_d.content);
              if (_r && typeof _r.text === "string" && _r.text !== _d.content) { _d.content = _r.text; _changed = true; }
            }
            if (typeof _d.text === "string" && _d.text.indexOf("<") >= 0) {
              const _r2 = stripNudgeText(_d.text);
              if (_r2 && typeof _r2.text === "string" && _r2.text !== _d.text) { _d.text = _r2.text; _changed = true; }
            }
          }
        }
        if (_changed) line = Buffer.from("data: " + JSON.stringify(_obj) + "\n", "utf8");
      }
    }
  } catch {}
  // v16.10 hold (extended v16.19, hardened v16.20): terminal finishes wait
  // for [DONE]/EOF on the plain chat path (translator legs excluded) so core
  // sees finish exactly once, at stream end (PR #49167 absorb semantics):
  //  - pure-terminal finish (any reason, empty deltas), first one: HOLD whole.
  //  - finish+payload in one chunk: strip finish_reason, forward content NOW,
  //    hold the original for end release.
  //  - after a hold: redundant pure-terminals are DROPPED; finish+payload
  //    chunks get finish stripped and payload forwarded.
  // v16.20: UNPARSEABLE data: lines pass through untouched (never JSON.parse
  // a non-JSON payload â€” a parse-then-rewrite would corrupt binary/base64).
  // v16.20: usage-only / empty-choices frames pass through (no choices or
  // empty choices => no finish to hold).
  if (!respTx && !clientGone && !res.destroyed) {
    let _ho = null;
    let _parseOk = false;
    try {
      const _ht = line.toString("utf8").trim();
      if (_ht.startsWith("data:")) {
        const _hp = _ht.slice(5).trim();
        if (_hp && _hp !== "[DONE]" && _hp !== "[D" + "ONE]") {
          _ho = JSON.parse(_hp);
          _parseOk = true;
        }
      }
    } catch { _ho = null; _parseOk = false; }
    if (_parseOk && _ho) {
      try {
          const _choices = _ho && Array.isArray(_ho.choices) ? _ho.choices : null;
          if (_choices && _choices.length > 0) {
            const _hasFr = _choices.some((c) => c && typeof c === "object" && c.finish_reason != null);
            if (_hasFr) {
              const _hasPayload = _choices.some((c) => c && deltaHasPayload(c.delta));
              if (heldFinish === null) {
                if (!_hasPayload) { heldFinish = line; return true; }
                const _strip = JSON.parse(JSON.stringify(_ho));
                for (const c of _strip.choices) { if (c && typeof c === "object") c.finish_reason = null; }
                heldFinish = line;
                line = Buffer.from("data: " + JSON.stringify(_strip) + "\n", "utf8");
              } else {
                if (!_hasPayload) return true;
                const _strip2 = JSON.parse(JSON.stringify(_ho));
                for (const c of _strip2.choices) { if (c && typeof c === "object") c.finish_reason = null; }
                line = Buffer.from("data: " + JSON.stringify(_strip2) + "\n", "utf8");
              }
            }
          }
      } catch {}
    }
  }
          if (clientGone || res.destroyed) return false;
          const text = line.toString("utf8");
          if (false) {
            try {
              for (const f of respTx.feed(text.endsWith("\n") ? text : text + "\n")) {
                if (clientGone || res.destroyed) return false;
                if (responsesWire) { try { const _ft = f.toString("utf8").trim(); if (_ft.startsWith("data:")) { const _pp = _ft.slice(5).trim(); if (_pp && _pp !== "[DONE]" && !typedResponsesFrame(_pp)) { const _cv = convertChatChunkToResponses(_pp); if (_cv) res.write(_cv); continue; } } } catch {} }
                if (!res.write(frameOf(f))) {
                  await new Promise((r) => { res.once("drain", r); res.once("close", r); });
                }
              }
            } catch (e) { console.error(`[tinyproxy] translator write failed:`, e?.message || e); return false; }
            if (text.includes("[DONE]")) sawDone = true;
            return !(clientGone || res.destroyed);
          }
          if (text.includes("[DONE]")) {
            sawDone = true;
            if (heldFinish) { // v16.10 release: held finish goes out ahead of DONE
              const _hf = heldFinish; heldFinish = null;
               try {
                 if (!(await writeChatFrame(_hf))) return false;
               } catch (e) { console.error(`[tinyproxy] held-finish write failed:`, e?.message || e); return false; }
              if (clientGone || res.destroyed) return false;
            }
            if (fixer.needsFinishSynth()) {
               try {
                 if (!(await writeChatFrame(fixer.synthFinishChunk()))) return false;
               } catch (e) { console.error(`[tinyproxy] synth write failed:`, e?.message || e); return false; }
              if (clientGone || res.destroyed) return false;
            }
          }
           try {
             if (!(await writeChatFrame(line))) return false;
           } catch (e) { console.error(`[tinyproxy] write failed:`, e?.message || e); return false; }
           return true;
        };
        try {
          // Forward the pre-commit head first (already validated SSE)
          // >>> v16 translator hook <<<
          for (const line of committed.head) {
            if (!await emitLine(line)) break;
          }
          // >>> v16 translator hook <<<
          for (;;) {
            if (clientGone || res.destroyed) { if (idleTimer) clearTimeout(idleTimer); break; }
            resetIdle();
            let rdPost;
             try { rdPost = await readWithIdle(reader, commitCtrl || mainCtrl, IDLE_TIMEOUT_MS); } catch (e) { try { (commitCtrl || mainCtrl)?.abort(); } catch {} console.error("[tinyproxy] post-commit idle timeout"); try { if (!res.writableEnded && !res.destroyed) { if (heldFinish) { try { await writeChatFrame(heldFinish); } catch {} heldFinish = null; } if (fixer.needsFinishSynth()) { try { await writeChatFrame(fixer.synthFinishChunk()); } catch {} } res.write("data: " + SSE_DONE_SENTINEL + "\n\n"); res.end(); } } catch {} break; }
            const { done, value } = rdPost;
            if (done) {
              if (idleTimer) clearTimeout(idleTimer);
              const tail = fixer.flush();
              if (tail.length) await emitLine(tail);
              break;
            }
            const { lines } = fixer.processChunk(value);
            for (const line of lines) {
              if (!await emitLine(line)) break;
            }
          }
        } catch (streamErr) {
          if (idleTimer) clearTimeout(idleTimer);
          console.error(`[tinyproxy] stream error:`, streamErr?.message);
          lastErr = streamErr;
        }
        // Never leave the client hanging on an unterminated stream.
        if (!clientGone && !res.destroyed) {
          if (false) {
            for (const f of respTx.finish()) {
              try { res.write(frameOf(f)); } catch {}
            }
          } else if (!sawDone) {
             if (heldFinish) { // v16.10 release: stream ended on a held finish â€” emit it + DONE, no error
               try { await writeChatFrame(heldFinish); res.write("data: [DONE]\n\n"); } catch {}
               heldFinish = null;
            } else if (responsesWire) {
              // Responses wire: every SSE frame needs a top-level `type` key â€”
              // terminate with a single typed frame, never chat-style [DONE].
              try {
                const rId = "resp_" + Math.random().toString(16).slice(2).padEnd(16, "0").slice(0, 16);
                const rNow = Math.floor(Date.now() / 1000);
                if (fixer.needsFinishSynth()) {
                  res.write(`data: ${JSON.stringify({ type: "response.completed", response: { id: rId, object: "response", created_at: rNow, status: "completed", model: "proxy-model", output: [], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } })}\n\n`);
                } else {
                  const rMsg = lastErr
                    ? `Upstream stream error: ${lastErr?.message || "unknown"}`
                    : `Upstream closed the stream without [DONE]`;
                  res.write(`data: ${JSON.stringify({ type: "response.failed", response: { id: rId, object: "response", created_at: rNow, status: "failed", model: "proxy-model", error: { code: "proxy_error", message: rMsg, type: "proxy_error" } } })}\n\n`);
                }
              } catch {}
            } else if (fixer.needsFinishSynth()) {
              // Upstream closed the stream but never sent finish_reason â€”
              // synthesize it so the client's parser sees a complete stream.
               try { await writeChatFrame(fixer.synthFinishChunk()); res.write("data: [DONE]\n\n"); } catch {}
            } else {
              const msg = lastErr
                ? `Upstream stream error: ${lastErr?.message || "unknown"}`
                : `Upstream closed the stream without [DONE]`;
              try { res.write(`data: ${JSON.stringify({ error: { message: msg, type: "proxy_error" } })}\n\ndata: [DONE]\n\n`); } catch {}
            }
          }
          try { lastModel = extractModel(raw); } catch {}
          res.end();
        }
        return;
      } catch (err) {
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
        try { res.end(`Proxy error: ${err?.message || String(err)}`); } catch {}
      }
    };
    server.on("request", onRequest);
    server.on("checkContinue", (req, res) => {
      try { res.writeContinue(); } catch {}
      onRequest(req, res);
    });

    // Hot-reload safety: a previous setup() in this process may still hold
    // the port (plugin reload does not tear it down). Destroy it first so
    // the fresh code actually binds instead of dying with EADDRINUSE.
    // (In-flight proxied streams break once at reload â€” acceptable.)
    try {
      const prev = globalThis.__tinyproxyServer;
      globalThis.__tinyproxyServer = null;
      if (prev) {
        try { prev.closeAllConnections?.(); } catch {}
        await new Promise((resolve) => { try { prev.close(resolve); } catch { resolve(); } });
      }
    } catch {}
    globalThis.__tinyproxyServer = server;

    server.listen(PORT, LISTEN_HOST, () => {
      console.log(`[tinyproxy] listening on http://${LISTEN_HOST}:${PORT} -> ${UPSTREAM}/v1`);
    });

    // Hot-reload safety: a previous setup() in this process may still hold
    // the port (plugin reload does not tear it down). Close it first so the
    // fresh code actually binds instead of dying with EADDRINUSE.
    server.on("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        console.error(`[tinyproxy] port ${PORT} busy â€” old listener was not released; restart OpenCode to load fresh code`);
      } else {
        console.error(`[tinyproxy] server error:`, err);
      }
    });

    // ===== BEGIN v16.16 crash-proofing =====
    // Bun can kill the whole OpenCode server when a plugin leaves unhandled
    // rejections (this bit us: the v16.13 const-reassign threw inside setup
    // and took the server down with it). Belt-and-braces:
    //   1. Global unhandledRejection/uncaughtException traps LOG and swallow
    //      instead of letting Bun abort the process. (Plugin-scoped global
    //      handlers â€” idempotent across hot reloads via a global flag.)
    //   2. onRequest is already try/catch-wrapped; keep it that way.
    //   3. Timers/watchdogs must never hold the process open after the
    //      server dies (all use unref'd timers or explicit clears).
    if (!globalThis.__tinyproxyCrashGuards) {
      globalThis.__tinyproxyCrashGuards = true;
      process.on("unhandledRejection", (reason) => {
        try { console.error("[tinyproxy] swallowed unhandledRejection:", (reason && (reason.stack || reason.message)) || reason); } catch {}
      });
      process.on("uncaughtException", (err) => {
        try { console.error("[tinyproxy] swallowed uncaughtException:", (err && (err.stack || err.message)) || err); } catch {}
      });
    }
    // ===== END v16.16 crash-proofing =====
  },
};
 
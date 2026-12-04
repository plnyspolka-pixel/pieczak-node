// Pieczak Pool protocol v1, shared by the node (volunteer side) and the hub.
// Zero dependencies: WebCrypto only, so the same file runs in Cloudflare Workers, Deno and Node 20+.
//
// A job is a compact JWS (RFC 7515) signed with Ed25519 by the hub. A node runs a job only when the
// signature matches a hub key its owner pinned, the job is fresh, addressed to this node, declared
// public, on the model allowlist and inside the owner's daily budget. Nothing else is accepted.

export const PROTOCOL = "pieczak-pool/1";
export const TYP = "pieczak-job+jws";
export const MAX_LIFETIME_S = 300;
export const SKEW_S = 60;

// Neurons per million tokens [input, output], Workers AI price list as read on 2026-12-04.
// This table is also the allowlist: a model without a known price cannot be budgeted, so it is refused.
export const PRICES = {
  "@cf/ibm-granite/granite-4.0-h-micro": [1542, 10158],
  "@cf/zai-org/glm-4.7-flash": [5500, 36400],
  "@cf/google/gemma-4-26b-a4b-it": [9091, 27273],
  "@cf/openai/gpt-oss-20b": [18182, 27273],
  "@cf/openai/gpt-oss-120b": [31818, 68182],
  "@cf/google/embeddinggemma-2": [154, 0],
  "@cf/baai/bge-m3": [1075, 0],
};
// Embedding models and the name of their input field (the older family takes "text", the newer "input").
export const EMBED = new Map([["@cf/google/embeddinggemma-2", "input"], ["@cf/baai/bge-m3", "text"]]);

const te = new TextEncoder(), td = new TextDecoder();

export function b64uEncode(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64uDecode(str) {
  if (typeof str !== "string" || !/^[A-Za-z0-9_-]*$/.test(str) || str.length % 4 === 1) throw new Error("bad base64url");
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", typeof text === "string" ? te.encode(text) : text));
}
export const sha256hex = async (text) => [...(await sha256(text))].map((b) => b.toString(16).padStart(2, "0")).join("");

// Key id: first 16 base64url characters of SHA-256 over the raw 32-byte public key.
export const keyId = async (publicKey) => b64uEncode(await sha256(b64uDecode(publicKey))).slice(0, 16);

export async function generateHubKey() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const { kty, crv, x, d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return { privateJwk: { kty, crv, x, d }, publicKey: x, kid: await keyId(x) };
}

export async function signJob(privateJwk, kid, payload) {
  const { kty, crv, x, d } = privateJwk;
  const key = await crypto.subtle.importKey("jwk", { kty, crv, x, d }, { name: "Ed25519" }, false, ["sign"]);
  const signed = b64uEncode(te.encode(JSON.stringify({ alg: "EdDSA", typ: TYP, kid }))) + "." + b64uEncode(te.encode(JSON.stringify(payload)));
  return signed + "." + b64uEncode(new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, te.encode(signed))));
}

const parsedKeys = new Map();
// "key1,key2" (base64url raw Ed25519 public keys) -> { kid: CryptoKey }. Two keys allow rotation.
export function hubKeys(list) {
  const src = String(list || "");
  if (!parsedKeys.has(src)) {
    parsedKeys.set(src, (async () => {
      const out = {};
      for (const pub of src.split(",").map((s) => s.trim()).filter(Boolean)) {
        out[await keyId(pub)] = await crypto.subtle.importKey("raw", b64uDecode(pub), { name: "Ed25519" }, false, ["verify"]);
      }
      return out;
    })());
  }
  return parsedKeys.get(src);
}

// Returns { ok: true, job, kid } or { ok: false, code }. `aud` is this node's own origin.
export async function verifyJob(token, keys, { now = Date.now() / 1000, aud } = {}) {
  const no = (code) => ({ ok: false, code });
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return no("bad_format");
  let head, job, sig;
  try { head = JSON.parse(td.decode(b64uDecode(parts[0]))); sig = b64uDecode(parts[2]); } catch { return no("bad_format"); }
  if (!head || head.alg !== "EdDSA" || head.typ !== TYP) return no("bad_format");
  const key = Object.hasOwn(keys, String(head.kid)) ? keys[head.kid] : null;
  if (!key) return no("unknown_key");
  if (!(await crypto.subtle.verify({ name: "Ed25519" }, key, sig, te.encode(parts[0] + "." + parts[1])))) return no("bad_signature");
  try { job = JSON.parse(td.decode(b64uDecode(parts[1]))); } catch { return no("bad_format"); }
  if (!job || typeof job !== "object" || typeof job.iat !== "number" || typeof job.exp !== "number") return no("bad_job");
  if (typeof job.jti !== "string" || job.jti.length < 8 || job.jti.length > 64) return no("bad_job");
  if (job.exp - job.iat > MAX_LIFETIME_S || job.exp <= job.iat) return no("lifetime_too_long");
  if (now > job.exp) return no("expired");
  if (job.iat > now + SKEW_S) return no("not_yet_valid");
  if (!aud || job.aud !== aud) return no("wrong_audience");
  return { ok: true, job, kid: head.kid };
}

export const neurons = (model, tokensIn, tokensOut) => (tokensIn * PRICES[model][0] + tokensOut * PRICES[model][1]) / 1e6;
// Upper estimate before the call: 2.5 UTF-8 bytes per token, so non-Latin scripts are not undercounted.
export const estimateTokens = (text) => Math.ceil(te.encode(text).length / 2.5);
export const round = (n) => Math.round(n * 1e6) / 1e6; // micro-neurons: tiny embedding jobs must not round down to free

// lim: { models: string[], maxInputChars, maxOutputTokens }. Returns { ok, estimate, chars } or { ok: false, code }.
export function validateJob(job, lim) {
  const no = (code) => ({ ok: false, code });
  if (!job || typeof job !== "object" || job.v !== 1) return no("bad_job");
  if (job.data_class !== "public") return no("not_public");
  if (typeof job.model !== "string" || !Object.hasOwn(PRICES, job.model) || !lim.models.includes(job.model)) return no("model_not_allowed");
  if (job.task === "embed") {
    if (!EMBED.has(job.model)) return no("model_not_allowed");
    if (!Array.isArray(job.texts) || !job.texts.length || job.texts.length > 64 || job.texts.some((t) => typeof t !== "string" || !t)) return no("bad_job");
    const chars = job.texts.reduce((n, t) => n + t.length, 0);
    if (chars > lim.maxInputChars) return no("too_large");
    return { ok: true, chars, estimate: neurons(job.model, job.texts.reduce((n, t) => n + estimateTokens(t), 0), 0) };
  }
  if (job.task !== "chat") return no("bad_task");
  if (EMBED.has(job.model)) return no("model_not_allowed");
  if (!Array.isArray(job.messages) || !job.messages.length || job.messages.length > 64) return no("bad_job");
  let chars = 0, tokens = 96; // chat templates add their own tokens (measured 2026-12-04: about 30 to 65 per request)
  for (const m of job.messages) {
    if (!m || !["system", "user", "assistant"].includes(m.role) || typeof m.content !== "string") return no("bad_job");
    chars += m.content.length; tokens += estimateTokens(m.content) + 8;
  }
  if (chars > lim.maxInputChars) return no("too_large");
  if (!Number.isInteger(job.max_tokens) || job.max_tokens < 1 || job.max_tokens > lim.maxOutputTokens) return no("too_large");
  if (job.temperature !== undefined && !(typeof job.temperature === "number" && job.temperature >= 0 && job.temperature <= 2)) return no("bad_job");
  return { ok: true, chars, estimate: neurons(job.model, tokens, job.max_tokens) };
}

// Some models report their own cost; when they do, that number wins over the price table.
export const reportedNeurons = (usage) => (typeof usage?.neurons === "number" && usage.neurons >= 0 ? usage.neurons : null);

// Workers AI answers in three shapes depending on the model family; read text and usage from any of them.
export function readChat(raw) {
  const r = raw && typeof raw === "object" ? (raw.result && typeof raw.result === "object" ? raw.result : raw) : {};
  let text = "";
  if (typeof r.response === "string") text = r.response;
  else if (Array.isArray(r.choices) && r.choices.length) text = r.choices[0]?.message?.content || "";
  else if (Array.isArray(r.output)) {
    for (const el of r.output) for (const c of el?.content || []) if (c?.type === "output_text" || c?.type === "text") text += c.text || "";
  }
  const u = r.usage || {};
  return {
    text: typeof text === "string" ? text : "",
    tin: Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0,
    tout: Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0,
    finish: r.choices?.[0]?.finish_reason === "length" ? "length" : "stop",
    reported: reportedNeurons(u),
  };
}

// Pieczak Node: gives a capped part of this account's Workers AI allowance to the public Pieczak pool.
// It runs only jobs signed by the pool key pinned in HUB_PUBLIC_KEY, only on public data, only on the
// models priced in protocol.mjs, and never above DAILY_NEURONS. No credential ever leaves this account.
// To stop: set PAUSED to "1" or delete the Worker.
import { PROTOCOL, PRICES, EMBED, hubKeys, verifyJob, validateJob, neurons, readChat, reportedNeurons, round } from "./protocol.mjs";
import { Ledger } from "./ledger.mjs";

export const VERSION = "0.1.1";
const METER = "neurons";
const MAX_BODY = 262144;
// These models can burn the whole output limit on hidden reasoning, so reasoning is turned down.
const REASONING = new Set(["@cf/openai/gpt-oss-20b", "@cf/openai/gpt-oss-120b", "@cf/google/gemma-4-26b-a4b-it", "@cf/zai-org/glm-4.7-flash"]);

const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...HEADERS } });
const fail = (status, code, message, extra = {}) => json({ ok: false, error: { code, message: message || code }, ...extra }, status);

export class LedgerDO {
  constructor(state) { this.ledger = new Ledger(state.storage); }
  async fetch(request) {
    const { op, args } = await request.json();
    if (!["reserve", "settle", "status"].includes(op)) return json({ ok: false, code: "bad_op" }, 400);
    return json(await this.ledger[op](args));
  }
}

async function ledger(env, op, args) {
  const stub = env.LEDGER.get(env.LEDGER.idFromName("main"));
  return (await stub.fetch("https://ledger/", { method: "POST", body: JSON.stringify({ op, args }) })).json();
}

function config(env) {
  const num = (v, d) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  const wanted = String(env.MODELS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return {
    name: String(env.DISPLAY_NAME || "anonymous").replace(/[\u0000-\u001f<>]/g, "").slice(0, 60) || "anonymous",
    dailyNeurons: num(env.DAILY_NEURONS, 5000),
    maxOutputTokens: num(env.MAX_OUTPUT_TOKENS, 2048),
    maxInputChars: num(env.MAX_INPUT_CHARS, 48000),
    models: wanted.length ? wanted.filter((m) => Object.hasOwn(PRICES, m)) : Object.keys(PRICES),
    paused: String(env.PAUSED || "0") === "1",
    hub: String(env.HUB_URL || "").replace(/\/+$/, ""),
  };
}

async function describe(env, cfg) {
  const st = await ledger(env, "status", { meter: METER, limit: cfg.dailyNeurons });
  return {
    protocol: PROTOCOL, kind: "node", version: VERSION, name: cfg.name, provider: "cloudflare-workers-ai", paused: cfg.paused,
    hub: cfg.hub || null, hub_keys: Object.keys(await hubKeys(env.HUB_PUBLIC_KEY)),
    compute_capability: { schema: "pieczak.compute.capability.v1", kind: "whole_model_api", tasks: ["chat", "embed"], sharded_inference: false, qualification: "existing_provider_policy" },
    accepts: { data_class: ["public"], tasks: ["chat", "embed"], models: cfg.models, max_output_tokens: cfg.maxOutputTokens, max_input_chars: cfg.maxInputChars },
    budget: { unit: METER, day: st.day, limit: st.limit, used: st.used, remaining: cfg.paused ? 0 : st.remaining, jobs: st.jobs },
    totals: st.totals,
  };
}

async function runModel(env, job) {
  if (job.task === "embed") {
    const raw = await env.AI.run(job.model, { [EMBED.get(job.model)]: job.texts });
    const r = raw?.result && typeof raw.result === "object" ? raw.result : raw;
    const rows = Array.isArray(r?.data) ? r.data : [];
    // Two answer shapes: a plain list of vectors, or OpenAI-style objects with an index.
    const vectors = rows.every((x) => Array.isArray(x)) ? rows : [...rows].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0)).map((x) => x?.embedding);
    if (vectors.length !== job.texts.length || vectors.some((v) => !Array.isArray(v) || !v.length)) throw new Error("embedding output malformed");
    return { output: { vectors }, tin: Number(r.usage?.prompt_tokens ?? r.usage?.input_tokens ?? 0) || 0, tout: 0, reported: reportedNeurons(r.usage) };
  }
  const extra = REASONING.has(job.model) ? { chat_template_kwargs: { enable_thinking: false }, reasoning_effort: "low" } : {};
  const r = readChat(await env.AI.run(job.model, { messages: job.messages, max_tokens: job.max_tokens, temperature: job.temperature ?? 0.2, ...extra }));
  return { output: { text: r.text, finish: r.finish }, tin: r.tin, tout: r.tout, reported: r.reported };
}

async function runJob(request, env, cfg, url) {
  if (cfg.paused) return fail(503, "paused");
  const raw = await request.text();
  if (raw.length > MAX_BODY) return fail(413, "too_large");
  let token;
  try { token = JSON.parse(raw).job; } catch { return fail(400, "bad_request"); }
  const v = await verifyJob(token, await hubKeys(env.HUB_PUBLIC_KEY), { aud: url.origin });
  if (!v.ok) return fail(401, v.code);
  const job = v.job, chk = validateJob(job, cfg);
  if (!chk.ok) return fail(chk.code === "too_large" ? 413 : 403, chk.code);
  const limit = cfg.dailyNeurons, id = { jti: job.jti, exp: job.exp };
  const hold = await ledger(env, "reserve", { ...id, meter: METER, amount: chk.estimate, limit });
  if (!hold.ok) return fail(hold.code === "replay" ? 409 : 429, hold.code, undefined, { budget: { unit: METER, remaining: hold.remaining ?? 0 } });
  let out;
  try { out = await runModel(env, job); } catch (e) {
    const message = String(e?.message || e).slice(0, 200);
    const spent = /3036|daily free allocation|\b429\b/i.test(message); // provider: today's allowance is gone
    const s = await ledger(env, "settle", { ...id, failed: true, exhausted: spent, limit });
    return fail(spent ? 429 : 502, spent ? "budget_exhausted" : "provider_error", message, { budget: { unit: METER, remaining: s.remaining ?? 0 } });
  }
  // Cost: the provider's own figure when it gives one, else tokens times the price table,
  // else (no usage at all, as with some embedding models) the upper estimate.
  const actual = out.reported ?? (out.tin || out.tout ? neurons(job.model, out.tin, out.tout) : chk.estimate);
  const s = await ledger(env, "settle", { ...id, actual, tin: out.tin, tout: out.tout, limit });
  return json({ ok: true, jti: job.jti, output: out.output, usage: { input_tokens: out.tin, output_tokens: out.tout, neurons: round(actual) },
    budget: { unit: METER, day: s.day, limit, remaining: s.remaining }, node: { name: cfg.name, version: VERSION } });
}

// One click on the status page: this node tells its pool "here I am". The pool then reads our descriptor
// back from our own address, so nobody can register a node they do not control under their own name.
async function join(request, env, cfg, url) {
  if (!cfg.hub) return page(await describe(env, cfg), request); // no pool address yet: the page says what to set
  const form = await request.formData().catch(() => null);
  const invite = String(form?.get("invite") || "").trim().slice(0, 80);
  let code = "unreachable", ok = false;
  try {
    const r = await fetch(cfg.hub + "/v1/nodes/register", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: url.origin, ...(invite ? { invite } : {}) }), signal: AbortSignal.timeout(20000) });
    const body = await r.json().catch(() => ({}));
    ok = r.ok && body.ok === true; code = ok ? "joined" : String(body?.error?.code || "http_" + r.status).slice(0, 40);
  } catch { /* stays unreachable */ }
  return page(await describe(env, cfg), request, { ok, code });
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const TEXT = {
  en: { title: "Pieczak Node", lead: "This Worker gives a capped part of this Cloudflare account's free AI allowance to the public Pieczak pool.",
    on: "Working", off: "Paused", name: "Shown in the public thank-you list as", today: "Today (UTC)", of: "of", unit: "neurons used", jobs: "jobs", all: "All time", given: "neurons given",
    rules: ["It runs only jobs signed by the pool it trusts. Key id:", "It accepts public data only and only the listed models.", "It never goes above the daily limit. To stop it, set PAUSED to 1 or delete this Worker."],
    join: "Connect to the pool", invite: "Invite code (only while the pool is invite-only)", joined: "Connected. Thank you.", refused: "The pool answered:", machine: "Machine-readable description",
    nohub: "Not connected to a pool yet. The pool is invite-only for now: your invitation gives the pool address to put in the HUB_URL setting." },
  pl: { title: "Węzeł Pieczaka", lead: "Ten Worker oddaje ograniczoną część darmowego limitu AI z tego konta Cloudflare do publicznej puli Pieczaka.",
    on: "Pracuje", off: "Wstrzymany", name: "Na publicznej liście podziękowań widoczny jako", today: "Dziś (UTC)", of: "z", unit: "neuronów zużyto", jobs: "zleceń", all: "Od początku", given: "neuronów oddano",
    rules: ["Wykonuje tylko zlecenia podpisane przez pulę, której ufa. Identyfikator klucza:", "Przyjmuje tylko dane publiczne i tylko modele z listy.", "Nigdy nie przekracza dziennego limitu. Żeby go zatrzymać, ustaw PAUSED na 1 albo usuń tego Workera."],
    join: "Połącz z pulą", invite: "Kod zaproszenia (tylko dopóki pula działa na zaproszenia)", joined: "Połączono. Dziękujemy.", refused: "Pula odpowiedziała:", machine: "Opis dla maszyn",
    nohub: "Jeszcze niepołączony z pulą. Pula działa na razie na zaproszenia: w zaproszeniu jest adres puli, który wpisujesz w ustawieniu HUB_URL." },
};
const CSS = "body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#07170f;color:#eaf5ee}main{max-width:40rem;margin:0 auto;padding:1.5rem}h1{margin:.2em 0}a{color:#7ee0a4}"
  + "dl{display:grid;grid-template-columns:auto 1fr;gap:.3rem 1rem}dt{color:#9fc4ad}dd{margin:0}input,button{font:inherit;padding:.5rem .7rem;border-radius:.4rem;border:1px solid #2f5a41}"
  + "input{background:#0d2418;color:inherit;width:100%;box-sizing:border-box;margin:.3rem 0 .6rem}button{background:#7ee0a4;color:#07170f;font-weight:600;cursor:pointer}.note{padding:.6rem .8rem;border:1px solid #2f5a41;border-radius:.4rem}";

function page(d, request, note) {
  const lang = /^\s*pl\b/i.test(request.headers.get("accept-language") || "") ? "pl" : "en", t = TEXT[lang], b = d.budget;
  const form = d.hub ? `<form method="post" action="/join"><label for="invite">${esc(t.invite)}</label><input id="invite" name="invite" maxlength="80" autocomplete="off"><button type="submit">${esc(t.join)}</button></form>`
    : `<p class="note">${esc(t.nohub)}</p>`;
  const html = `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(t.title)}</title><style>${CSS}</style></head><body><main>
<h1>${esc(t.title)}</h1><p>${esc(t.lead)}</p>
${note ? `<p class="note" role="status">${note.ok ? esc(t.joined) : `${esc(t.refused)} <code>${esc(note.code)}</code>`}</p>` : ""}
<dl><dt>Status</dt><dd>${esc(d.paused ? t.off : t.on)}</dd>
<dt>${esc(t.name)}</dt><dd>${esc(d.name)}</dd>
<dt>${esc(t.today)}</dt><dd>${b.used} ${esc(t.of)} ${b.limit} ${esc(t.unit)}, ${b.jobs} ${esc(t.jobs)}</dd>
<dt>${esc(t.all)}</dt><dd>${d.totals.units} ${esc(t.given)}, ${d.totals.jobs} ${esc(t.jobs)}</dd></dl>
<ul><li>${esc(t.rules[0])} <code>${esc(d.hub_keys.join(", ") || "-")}</code></li><li>${esc(t.rules[1])}</li><li>${esc(t.rules[2])}</li></ul>
${form}<p><a href="/.well-known/pieczak-node">${esc(t.machine)}</a></p>
</main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", ...HEADERS,
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" } });
}

export async function handle(request, env) {
  const url = new URL(request.url), cfg = config(env);
  try {
    if (request.method === "POST" && url.pathname === "/v1/job") return await runJob(request, env, cfg, url);
    if (request.method === "POST" && url.pathname === "/join") return await join(request, env, cfg, url);
    if (request.method !== "GET" && request.method !== "HEAD") return fail(405, "method_not_allowed");
    if (url.pathname === "/.well-known/pieczak-node") return json(await describe(env, cfg));
    if (url.pathname === "/") return page(await describe(env, cfg), request);
    return fail(404, "not_found");
  } catch (e) {
    return fail(500, "internal", String(e?.message || e).slice(0, 200));
  }
}

export default { fetch: (request, env) => handle(request, env) };

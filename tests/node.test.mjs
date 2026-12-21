import test from "node:test";
import assert from "node:assert/strict";
import { signJob, neurons, round } from "../src/protocol.mjs";
import { Ledger } from "../src/ledger.mjs";
import { key, otherKey, nodeEnv, fakeAI, callNode, post, wire, MemoryStorage } from "./helpers.mjs";

const MODEL = "@cf/ibm-granite/granite-4.0-h-micro";
const now = () => Math.floor(Date.now() / 1000);
const job = (over = {}) => ({ v: 1, task: "chat", data_class: "public", model: MODEL, messages: [{ role: "user", content: "Say hi" }], max_tokens: 100,
  aud: "https://node-a.test", jti: crypto.randomUUID(), iat: now(), exp: now() + 120, ...over });
const send = async (env, payload, signer = key) => {
  const r = await callNode(env, "/v1/job", post({ job: await signJob(signer.privateJwk, signer.kid, payload) }));
  return { status: r.status, body: await r.json() };
};
const COST = neurons(MODEL, 100, 50); // udawany model zgłasza 100 tokenów wejścia i 50 wyjścia

test("węzeł wykonuje podpisane zlecenie i rozlicza je z budżetu właściciela", async () => {
  const env = nodeEnv();
  const { status, body } = await send(env, job());
  assert.equal(status, 200); assert.equal(body.ok, true); assert.equal(body.output.text, "ok");
  assert.equal(body.usage.neurons, round(COST)); assert.equal(body.budget.remaining, round(100 - COST)); assert.equal(body.budget.limit, 100);
  assert.equal(env.AI.calls.length, 1);
  assert.deepEqual(env.AI.calls[0].input.messages, [{ role: "user", content: "Say hi" }]);
  assert.equal(env.AI.calls[0].input.max_tokens, 100);
});

test("to samo zlecenie drugi raz nie przechodzi (ochrona przed powtórzeniem)", async () => {
  const env = nodeEnv(), payload = job();
  assert.equal((await send(env, payload)).status, 200);
  const again = await send(env, payload);
  assert.equal(again.status, 409); assert.equal(again.body.error.code, "replay");
  assert.equal(env.AI.calls.length, 1);
});

test("węzeł nie przekracza dziennego limitu, nawet o jedno zlecenie", async () => {
  const env = nodeEnv({ DAILY_NEURONS: "1.5" }); // rezerwacja na jedno zlecenie to ok. 1,18 neuronu
  assert.equal((await send(env, job())).status, 200);
  const second = await send(env, job());
  assert.equal(second.status, 429); assert.equal(second.body.error.code, "budget_exhausted");
  assert.equal(second.body.budget.remaining, round(1.5 - COST));
  assert.equal(env.AI.calls.length, 1);
});

test("bez ważnego podpisu puli, cudze albo niepubliczne zlecenie nie dochodzi do modelu", async () => {
  const env = nodeEnv();
  assert.equal((await send(env, job(), otherKey)).body.error.code, "unknown_key");
  assert.equal((await callNode(env, "/v1/job", post({ job: "not.a.token" }))).status, 401);
  assert.equal((await callNode(env, "/v1/job", { method: "POST", body: "{" })).status, 400);
  assert.equal((await send(env, job({ aud: "https://someone-else.test" }))).body.error.code, "wrong_audience");
  assert.equal((await send(env, job({ data_class: "private" }))).body.error.code, "not_public");
  assert.equal((await send(env, job({ model: "@cf/meta/llama-9-huge" }))).body.error.code, "model_not_allowed");
  assert.equal((await send(env, job({ max_tokens: 50000 }))).status, 413);
  assert.equal(env.AI.calls.length, 0);
});

test("właściciel może zawęzić listę modeli", async () => {
  const env = nodeEnv({ MODELS: "@cf/zai-org/glm-4.7-flash, @cf/nie/istnieje" });
  assert.equal((await send(env, job())).body.error.code, "model_not_allowed");
  assert.equal((await send(env, job({ model: "@cf/zai-org/glm-4.7-flash" }))).status, 200);
  assert.deepEqual((await (await callNode(env, "/.well-known/pieczak-node")).json()).accepts.models, ["@cf/zai-org/glm-4.7-flash"]);
});

test("wyłącznik PAUSED zatrzymuje pracę od razu", async () => {
  const env = nodeEnv({ PAUSED: "1" });
  const { status, body } = await send(env, job());
  assert.equal(status, 503); assert.equal(body.error.code, "paused"); assert.equal(env.AI.calls.length, 0);
  const d = await (await callNode(env, "/.well-known/pieczak-node")).json();
  assert.equal(d.paused, true); assert.equal(d.budget.remaining, 0);
});

test("błąd dostawcy zwalnia rezerwację, a wyczerpany limit konta zamyka dzień", async () => {
  const broken = nodeEnv({}, fakeAI(() => { throw new Error("upstream timeout"); }));
  const a = await send(broken, job());
  assert.equal(a.status, 502); assert.equal(a.body.error.code, "provider_error"); assert.equal(a.body.budget.remaining, 100);
  const spent = nodeEnv({}, fakeAI(() => { throw new Error("3036: you have used up your daily free allocation of 10,000 neurons"); }));
  const b = await send(spent, job());
  assert.equal(b.status, 429); assert.equal(b.body.error.code, "budget_exhausted"); assert.equal(b.body.budget.remaining, 0);
  assert.equal((await send(spent, job())).status, 429);
  assert.equal(spent.AI.calls.length, 1, "po komunikacie dostawcy węzeł już go nie woła");
});

test("opis węzła podaje budżet, zasady i identyfikator przypiętego klucza", async () => {
  const env = nodeEnv({ HUB_URL: "https://hub.test/" });
  await send(env, job());
  const d = await (await callNode(env, "/.well-known/pieczak-node")).json();
  assert.equal(d.protocol, "pieczak-pool/1"); assert.equal(d.kind, "node"); assert.deepEqual(d.hub_keys, [key.kid]);
  assert.equal(d.name, "Test Node"); assert.equal(d.hub, "https://hub.test");
  assert.equal(d.budget.limit, 100); assert.equal(d.budget.jobs, 1); assert.equal(d.totals.jobs, 1); assert.equal(d.totals.units, round(COST));
  assert.deepEqual(d.accepts.data_class, ["public"]); assert.deepEqual(d.accepts.tasks, ["chat", "embed"]);
});

test("osadzenia: wektor na każdy tekst, koszt z ostrożnego szacunku", async () => {
  const env = nodeEnv({}, fakeAI((model, input) => ({ data: input.text.map(() => [0.1, 0.2, 0.3]), shape: [input.text.length, 3] })));
  const { status, body } = await send(env, job({ task: "embed", model: "@cf/baai/bge-m3", texts: ["raz", "dwa"], messages: undefined, max_tokens: undefined }));
  assert.equal(status, 200); assert.equal(body.output.vectors.length, 2); assert.ok(body.usage.neurons > 0);
  assert.deepEqual(env.AI.calls[0].input, { text: ["raz", "dwa"] });
  // Nowsza rodzina modeli: pole "input", odpowiedź w stylu OpenAI i koszt podany przez dostawcę.
  const modern = nodeEnv({}, fakeAI((model, input) => ({ data: [{ index: 1, embedding: [2, 2] }, { index: 0, embedding: [1, 1] }], usage: { prompt_tokens: 4, neurons: 0.0006 } })));
  const m = await send(modern, job({ task: "embed", model: "@cf/google/embeddinggemma-2", texts: ["raz", "dwa"], messages: undefined, max_tokens: undefined }));
  assert.deepEqual(m.body.output.vectors, [[1, 1], [2, 2]], "wektory w kolejności tekstów"); assert.equal(m.body.usage.neurons, 0.0006);
  assert.deepEqual(modern.AI.calls[0].input, { input: ["raz", "dwa"] });
  const short = nodeEnv({}, fakeAI(() => ({ data: [[1]] })));
  assert.equal((await send(short, job({ task: "embed", model: "@cf/baai/bge-m3", texts: ["raz", "dwa"], messages: undefined, max_tokens: undefined }))).status, 502);
});

test("księga: rezerwacja nierozliczona do wygaśnięcia liczy się jako wydana", async () => {
  let t = Date.parse("2026-12-04T10:00:00Z");
  const led = new Ledger(new MemoryStorage(), () => t), exp = t / 1000 + 120, q = { meter: "neurons", limit: 100 };
  assert.equal((await led.reserve({ jti: "job-aaaaaaaa", exp, amount: 30, ...q })).ok, true);
  assert.equal((await led.status(q)).remaining, 70);
  t += 200_000; // po wygaśnięciu i zapasie na różnicę zegarów
  const st = await led.status(q);
  assert.equal(st.used, 30); assert.equal(st.held, 0); assert.equal(st.remaining, 70);
  assert.equal((await led.settle({ jti: "job-aaaaaaaa", exp, actual: 1, limit: 100 })).code, "unknown_job");
});

test("księga: nowa doba UTC zaczyna z pełnym budżetem, a suma oddanej mocy zostaje", async () => {
  let t = Date.parse("2026-12-04T23:59:00Z");
  const led = new Ledger(new MemoryStorage(), () => t), exp = t / 1000 + 60, q = { meter: "neurons", limit: 100 };
  await led.reserve({ jti: "job-bbbbbbbb", exp, amount: 90, ...q });
  await led.settle({ jti: "job-bbbbbbbb", exp, actual: 90, limit: 100 });
  assert.equal((await led.status(q)).remaining, 10);
  assert.equal((await led.reserve({ jti: "job-cccccccc", exp, amount: 11, ...q })).code, "budget_exhausted");
  t = Date.parse("2026-12-05T00:00:30Z");
  const st = await led.status(q);
  assert.equal(st.day, "2026-12-05"); assert.equal(st.remaining, 100); assert.equal(st.totals.units, 90);
});

test("strona statusu: po polsku i po angielsku, bez zewnętrznych zasobów i skryptów", async () => {
  const env = nodeEnv({ DISPLAY_NAME: "Ala <script>", HUB_URL: "https://hub.test" });
  const en = await callNode(env, "/"), html = await en.text();
  assert.match(en.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(html, /<html lang="en">/); assert.match(html, /Pieczak Node/); assert.match(html, /Ala script/);
  assert.doesNotMatch(html, /<script|(src|href|action)=["']https?:/i);
  const pl = await (await callNode(env, "/", { headers: { "accept-language": "pl-PL,pl;q=0.9" } })).text();
  assert.match(pl, /<html lang="pl">/); assert.match(pl, /Węzeł Pieczaka/); assert.match(pl, /<form method="post" action="\/join">/);
  assert.doesNotMatch(await (await callNode(nodeEnv(), "/")).text(), /<form/, "bez adresu puli nie ma przycisku łączenia");
});

const click = (env, invite = "") => callNode(env, "/join", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "invite=" + encodeURIComponent(invite) });

test("łączenie z pulą: węzeł zgłasza tylko własny adres i pokazuje odpowiedź puli", async (t) => {
  const env = nodeEnv({ HUB_URL: "https://hub.test/" }), calls = [];
  let answer = () => Response.json({ ok: true });
  wire(t, { "https://hub.test": async (request) => { calls.push({ path: new URL(request.url).pathname, body: await request.json() }); return answer(); } });
  assert.match(await (await click(env, "kod-123")).text(), /Connected\. Thank you\./);
  assert.deepEqual(calls[0], { path: "/v1/nodes/register", body: { url: "https://node-a.test", invite: "kod-123" } });
  await click(env);
  assert.deepEqual(calls[1].body, { url: "https://node-a.test" }, "bez kodu pole invite nie jest wysyłane");
  answer = () => Response.json({ ok: false, error: { code: "enrollment_closed" } }, { status: 403 });
  assert.match(await (await click(env)).text(), /The pool answered: <code>enrollment_closed<\/code>/);
  answer = () => { throw new TypeError("fetch failed"); };
  assert.match(await (await click(env)).text(), /<code>unreachable<\/code>/);
});

test("bez adresu puli strona mówi, co ustawić, i węzeł nigdzie nie dzwoni", async (t) => {
  const env = nodeEnv(), seen = wire(t, {});
  const html = await (await click(env, "kod-123")).text();
  assert.match(html, /Not connected to a pool yet/); assert.match(html, /HUB_URL/);
  assert.doesNotMatch(html, /<form|The pool answered/);
  assert.deepEqual(seen, []);
  assert.match(await (await callNode(env, "/", { headers: { "accept-language": "pl" } })).text(), /Jeszcze niepołączony z pulą/);
});

test("nieznane ścieżki i metody dostają jasny błąd", async () => {
  const env = nodeEnv();
  assert.equal((await callNode(env, "/v1/unknown")).status, 404);
  assert.equal((await callNode(env, "/", { method: "DELETE" })).status, 405);
});

test("Swarm capability is descriptive only: no shard dispatch or GPU capacity", async () => {
  const env = nodeEnv();
  const d = await (await callNode(env, "/.well-known/pieczak-node")).json();
  assert.deepEqual(d.compute_capability, {
    schema: "pieczak.compute.capability.v1", kind: "whole_model_api",
    tasks: ["chat", "embed"], sharded_inference: false, qualification: "existing_provider_policy"
  });
  const denied = await send(env, job({task:"sharded_inference"}));
  assert.equal(denied.status, 403);
  assert.equal(env.AI.calls.length, 0);
  const paused = await (await callNode(nodeEnv({PAUSED:"1"}), "/.well-known/pieczak-node")).json();
  assert.equal(paused.budget.remaining, 0);
  assert.equal(paused.compute_capability.sharded_inference, false);
});

import test from "node:test";
import assert from "node:assert/strict";
import { signJob, verifyJob, hubKeys, validateJob, neurons, estimateTokens, b64uEncode, b64uDecode, generateHubKey, keyId, readChat, PRICES } from "../src/protocol.mjs";
import { key, otherKey } from "./helpers.mjs";

const AUD = "https://node-a.test", MODEL = "@cf/ibm-granite/granite-4.0-h-micro";
const now = () => Math.floor(Date.now() / 1000);
const base = (over = {}) => ({ v: 1, task: "chat", data_class: "public", model: MODEL, messages: [{ role: "user", content: "Hello" }], max_tokens: 64,
  aud: AUD, jti: crypto.randomUUID(), iat: now(), exp: now() + 120, ...over });
const keys = await hubKeys(key.publicKey);
const sign = (over, signer = key, kid = signer.kid) => signJob(signer.privateJwk, kid, base(over));
const code = async (token, aud = AUD) => (await verifyJob(token, keys, { aud })).code;
const LIM = { models: Object.keys(PRICES), maxInputChars: 1000, maxOutputTokens: 256 };

test("podpis: zlecenie puli przechodzi, a zmienione choćby o jedno pole nie", async () => {
  const token = await sign();
  const v = await verifyJob(token, keys, { aud: AUD });
  assert.equal(v.ok, true); assert.equal(v.job.model, MODEL); assert.equal(v.kid, key.kid);
  const [head, , sig] = token.split(".");
  const forged = b64uEncode(new TextEncoder().encode(JSON.stringify({ ...v.job, max_tokens: 9999 })));
  assert.equal(await code(`${head}.${forged}.${sig}`), "bad_signature");
});

test("podpis: obcy klucz, podszycie pod nasz identyfikator i brak algorytmu odpadają", async () => {
  assert.equal(await code(await sign({}, otherKey)), "unknown_key");
  assert.equal(await code(await sign({}, otherKey, key.kid)), "bad_signature");
  const none = b64uEncode(new TextEncoder().encode(JSON.stringify({ alg: "none", typ: "pieczak-job+jws", kid: key.kid })));
  assert.equal(await code(`${none}.${(await sign()).split(".")[1]}.`), "bad_format");
  assert.equal(await code("a.b"), "bad_format");
  assert.equal(await code(undefined), "bad_format");
  assert.equal(await code(await sign({}, otherKey, "__proto__")), "unknown_key");
});

test("podpis: zły adresat, stare, przyszłe i zbyt długie zlecenie odpadają", async () => {
  assert.equal(await code(await sign(), "https://node-b.test"), "wrong_audience");
  assert.equal(await code(await sign({ iat: now() - 300, exp: now() - 100 })), "expired");
  assert.equal(await code(await sign({ exp: now() + 3600 })), "lifetime_too_long");
  assert.equal(await code(await sign({ iat: now() + 600, exp: now() + 700 })), "not_yet_valid");
  assert.equal(await code(await sign({ jti: "x" })), "bad_job");
  assert.equal(await code(await sign({ exp: "jutro" })), "bad_job");
});

test("walidacja: tylko dane publiczne, tylko modele z cennika, limity rozmiaru", () => {
  const check = (over, lim = LIM) => validateJob(base(over), lim);
  assert.equal(check().ok, true);
  assert.equal(check({ data_class: "private" }).code, "not_public");
  assert.equal(check({ data_class: undefined }).code, "not_public");
  assert.equal(check({ model: "@cf/unknown/model" }).code, "model_not_allowed");
  assert.equal(check({ model: "__proto__" }).code, "model_not_allowed");
  assert.equal(check({}, { ...LIM, models: ["@cf/zai-org/glm-4.7-flash"] }).code, "model_not_allowed");
  assert.equal(check({ max_tokens: 100000 }).code, "too_large");
  assert.equal(check({ messages: [{ role: "user", content: "x".repeat(2000) }] }).code, "too_large");
  assert.equal(check({ messages: [{ role: "tool", content: "x" }] }).code, "bad_job");
  assert.equal(check({ temperature: 9 }).code, "bad_job");
  assert.equal(check({ task: "shell" }).code, "bad_task");
  assert.equal(check({ v: 2 }).code, "bad_job");
  assert.equal(check({ task: "embed", model: "@cf/baai/bge-m3", texts: ["a", "b"] }).ok, true);
  assert.equal(check({ task: "embed", texts: ["a"] }).code, "model_not_allowed");
  assert.equal(check({ model: "@cf/baai/bge-m3" }).code, "model_not_allowed");
});

test("szacunek neuronów pochodzi z cennika i ma zapas dla alfabetów innych niż łaciński", () => {
  assert.equal(neurons(MODEL, 1e6, 1e6), 1542 + 10158);
  assert.equal(estimateTokens("abcde"), 2);
  assert.ok(estimateTokens("汉字汉字汉字") >= 6, "znak spoza łaciny to co najmniej jeden token");
  const small = validateJob(base(), LIM).estimate, big = validateJob(base({ max_tokens: 256 }), LIM).estimate;
  assert.ok(small > 0 && big > small);
});

test("base64url: duże dane wracają bez zmian, śmieci są odrzucane", () => {
  const bytes = crypto.getRandomValues(new Uint8Array(60000));
  assert.deepEqual(b64uDecode(b64uEncode(bytes)), bytes);
  assert.throws(() => b64uDecode("a+b/")); assert.throws(() => b64uDecode("abcde")); assert.throws(() => b64uDecode(null));
});

test("identyfikator klucza zależy tylko od klucza publicznego, a klucz prywatny nie ma zbędnych pól", async () => {
  const k = await generateHubKey();
  assert.equal(k.kid, await keyId(k.publicKey)); assert.equal(k.kid.length, 16); assert.notEqual(k.kid, key.kid);
  assert.deepEqual(Object.keys(k.privateJwk).sort(), ["crv", "d", "kty", "x"]);
});

test("odpowiedź modelu: każdy kształt Workers AI daje ten sam wynik", () => {
  const u = { prompt_tokens: 7, completion_tokens: 3 };
  for (const raw of [{ response: "hej", usage: u }, { result: { response: "hej", usage: u } },
    { choices: [{ message: { content: "hej" }, finish_reason: "stop" }], usage: u },
    { output: [{ content: [{ type: "output_text", text: "hej" }] }], usage: { input_tokens: 7, output_tokens: 3 } }]) {
    assert.deepEqual(readChat(raw), { text: "hej", tin: 7, tout: 3, finish: "stop", reported: null });
  }
  assert.equal(readChat({ choices: [{ message: { content: "x" }, finish_reason: "length" }] }).finish, "length");
  assert.deepEqual(readChat(null), { text: "", tin: 0, tout: 0, finish: "stop", reported: null });
  assert.equal(readChat({ response: "x", usage: { ...u, neurons: 0.25 } }).reported, 0.25, "koszt podany przez dostawcę");
});

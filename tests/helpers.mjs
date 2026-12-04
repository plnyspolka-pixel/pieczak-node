// Test helpers for the node: in-memory storage instead of a Durable Object, a fake model, a fake network.
// This file goes to the public node repository together with the node tests, so it must not import
// anything from the hub. Helpers for the hub are in hub-helpers.mjs.
import { generateHubKey } from "../src/protocol.mjs";
import { handle as nodeHandle, LedgerDO } from "../src/worker.mjs";

export class MemoryStorage {
  constructor() { this.m = new Map(); }
  async get(k) { return structuredClone(this.m.get(k)); }
  async put(k, v) { this.m.set(k, structuredClone(v)); }
  async delete(k) { return this.m.delete(k); }
  async list({ prefix = "", limit = Infinity } = {}) {
    const out = new Map();
    for (const k of [...this.m.keys()].sort()) {
      if (out.size >= limit) break;
      if (k.startsWith(prefix)) out.set(k, structuredClone(this.m.get(k)));
    }
    return out;
  }
}

// A Durable Object namespace with one in-memory object.
export function namespace(Klass) {
  const storage = new MemoryStorage(), object = new Klass({ storage });
  return { storage, idFromName: (n) => n, get: () => ({ fetch: (url, init) => object.fetch(new Request(url, init)) }) };
}

// Fake Workers AI: counts calls and answers in the shape given by `answer`.
export function fakeAI(answer = () => ({ response: "ok", usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } })) {
  const calls = [];
  return { calls, run: async (model, input) => { calls.push({ model, input }); return answer(model, input); } };
}

// Two throwaway pool keys, made fresh for every test run. `key` is the one the test node trusts.
export const key = await generateHubKey();
export const otherKey = await generateHubKey();

export function nodeEnv(vars = {}, ai = fakeAI()) {
  return { AI: ai, LEDGER: namespace(LedgerDO), HUB_PUBLIC_KEY: key.publicKey, DAILY_NEURONS: "100", DISPLAY_NAME: "Test Node", ...vars };
}

export const callNode = (env, path, init) => nodeHandle(new Request("https://node-a.test" + path, init), env);
export const post = (body, headers = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

// Test network: an address leads straight to a node's code, or to a function standing in for a server.
// Any other address fails like a dead host. Returns the list of addresses that were called.
export function wire(t, nodes) {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init), url = new URL(request.url);
    seen.push(url.origin + url.pathname);
    const target = nodes[url.origin];
    if (!target) throw new TypeError("fetch failed: " + url.origin);
    return typeof target === "function" ? target(request) : nodeHandle(request, target);
  });
  return seen;
}

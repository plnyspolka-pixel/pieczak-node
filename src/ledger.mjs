// Node ledger: the owner's daily budget and replay protection. Works on any get/put/delete/list
// storage; in production that is a SQLite-backed Durable Object, which serialises calls for us.
// Rule of thumb everywhere below: when in doubt, count capacity as spent, never as free.
import { SKEW_S, round } from "./protocol.mjs";

export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const nonceKey = (exp, jti) => `n:${String(Math.floor(exp)).padStart(12, "0")}:${jti}`;

export class Ledger {
  constructor(storage, now = () => Date.now()) { this.s = storage; this.now = now; }

  async #day(day, meter) { return (await this.s.get(`d:${day}:${meter}`)) || { used: 0, held: 0, jobs: 0 }; }

  // Nonces are keyed by expiry, so the oldest come first and the sweep can stop at the first live one.
  async #sweep(nowMs) {
    for (const [key, n] of await this.s.list({ prefix: "n:", limit: 64 })) {
      if ((n.exp + SKEW_S) * 1000 > nowMs) break;
      if (!n.done) { // never settled (crash, timeout): the hold becomes spent
        const d = await this.#day(n.day, n.meter);
        d.held = round(Math.max(0, d.held - n.amount)); d.used = round(d.used + n.amount);
        await this.s.put(`d:${n.day}:${n.meter}`, d);
      }
      await this.s.delete(key);
    }
  }

  async reserve({ jti, exp, meter, amount, limit }) {
    const nowMs = this.now(), day = dayOf(nowMs);
    await this.#sweep(nowMs);
    if (await this.s.get(nonceKey(exp, jti))) return { ok: false, code: "replay" };
    const d = await this.#day(day, meter);
    const remaining = round(Math.max(0, limit - d.used - d.held));
    if (!(amount >= 0) || amount > remaining) return { ok: false, code: "budget_exhausted", remaining };
    d.held = round(d.held + amount);
    await this.s.put(`d:${day}:${meter}`, d);
    await this.s.put(nonceKey(exp, jti), { exp, day, meter, amount });
    return { ok: true, day };
  }

  async settle({ jti, exp, actual = 0, tin = 0, tout = 0, failed = false, exhausted = false, limit }) {
    const n = await this.s.get(nonceKey(exp, jti));
    if (!n || n.done) return { ok: false, code: "unknown_job" };
    const d = await this.#day(n.day, n.meter);
    d.held = round(Math.max(0, d.held - n.amount));
    if (!failed) { d.used = round(d.used + actual); d.jobs += 1; }
    if (exhausted) d.used = Math.max(d.used, limit); // the provider says today's allowance is gone
    await this.s.put(`d:${n.day}:${n.meter}`, d);
    await this.s.put(nonceKey(exp, jti), { ...n, done: true });
    if (!failed) {
      const t = (await this.s.get("tot")) || { jobs: 0, units: 0, tin: 0, tout: 0, since: n.day };
      await this.s.put("tot", { jobs: t.jobs + 1, units: round(t.units + actual), tin: t.tin + tin, tout: t.tout + tout, since: t.since });
    }
    return { ok: true, day: n.day, used: d.used, remaining: round(Math.max(0, limit - d.used - d.held)) };
  }

  async status({ meter, limit }) {
    const nowMs = this.now(), day = dayOf(nowMs);
    await this.#sweep(nowMs);
    const d = await this.#day(day, meter);
    return { day, limit, used: d.used, held: d.held, remaining: round(Math.max(0, limit - d.used - d.held)), jobs: d.jobs,
      totals: (await this.s.get("tot")) || { jobs: 0, units: 0, tin: 0, tout: 0, since: null } };
  }
}

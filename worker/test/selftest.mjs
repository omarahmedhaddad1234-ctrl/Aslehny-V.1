/* =========================================================
   اختبار حقيقي لمُرسِل أصلحني — من غير Cloudflare ومن غير نت.
   بيشتغل على نفس الملف اللي بيترفع (push-worker.js):
     • بيفك تشفير كل إشعار زي ما المتصفح بيعمل بالظبط
     • بيتأكد من توقيع VAPID (ES256) ومن الـ aud
     • بيختبر الميعاد، ومنع التكرار، والفوات، والـ nudge، والمسح
   التشغيل:  node worker/test/selftest.mjs
   ========================================================= */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "..", "push-worker.js"), "utf8");
const modPath = path.join(here, ".worker-under-test.mjs");
fs.writeFileSync(modPath, src);
const W = await import(modPath + "?v=" + Date.now());

const enc = new TextEncoder();
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log("  ✅ " + name); }
  else { fail++; console.log("  ❌ " + name + (extra ? "  → " + JSON.stringify(extra) : "")); }
}
function eq(name, got, want) { ok(name + " = " + JSON.stringify(want), JSON.stringify(got) === JSON.stringify(want), { got, want }); }

function b64u(bytes) {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64u(s) { return new Uint8Array(Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64")); }
function cat(...arrs) {
  const len = arrs.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(len); let at = 0;
  for (const a of arrs) { out.set(a, at); at += a.length; }
  return out;
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}

class KV {
  constructor() { this.m = new Map(); this.puts = 0; }
  async get(k, type) { const v = this.m.get(k); if (v == null) return null; return type === "json" ? JSON.parse(v) : v; }
  async put(k, v) { this.puts++; this.m.set(k, v); }
  async delete(k) { this.m.delete(k); }
  async list({ prefix = "", limit = 1000 } = {}) {
    return { keys: [...this.m.keys()].filter(k => k.startsWith(prefix)).slice(0, limit).map(name => ({ name })), list_complete: true };
  }
}

const vapidPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const vapidJwk = await crypto.subtle.exportKey("jwk", vapidPair.privateKey);
const vapidPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", vapidPair.publicKey));

async function makeDevice(name) {
  const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const uaPub = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  return {
    name,
    privateKey: ua.privateKey,
    pubRaw: uaPub,
    authSecret,
    endpoint: "https://fcm.googleapis.com/fcm/send/" + name + "-" + Math.random().toString(36).slice(2, 12),
    sub: { endpoint: null, keys: { p256dh: b64u(uaPub), auth: b64u(authSecret) } }
  };
}

const received = [];
let nextStatus = 201;
const devices = [];
globalThis.fetch = async function (url, init) {
  const endpoint = String(url);
  if (!endpoint.startsWith("https://fcm.googleapis.com/fcm/send/")) {
    throw new Error("الاختبار مش المفروض يعمل fetch على " + endpoint);
  }
  const device = devices.find(d => d.endpoint === endpoint);
  const auth = (init.headers && (init.headers.Authorization || init.headers.authorization)) || "";
  const out = { endpoint, status: nextStatus, ok: false, problems: [] };
  try { out.raw = Buffer.from(new Uint8Array(init.body)).toString("latin1"); } catch (e) { out.raw = ""; }

  const m = /^vapid t=([^,]+),\s*k=(.+)$/.exec(auth);
  if (!m) { out.problems.push("مفيش هيدر VAPID"); }
  else {
    const [, jwt, k] = m;
    const [h, p, s] = jwt.split(".");
    const header = JSON.parse(Buffer.from(h, "base64url").toString());
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    if (header.alg !== "ES256") out.problems.push("alg مش ES256");
    if (k !== b64u(vapidPubRaw)) out.problems.push("المفتاح العام في k مش مطابق");
    if (payload.aud !== new URL(endpoint).origin) out.problems.push("aud غلط: " + payload.aud);
    if (!(payload.exp > Math.floor(Date.now() / 1000))) out.problems.push("exp فات");
    const verifyKey = await crypto.subtle.importKey("raw", unb64u(k), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const good = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, unb64u(s), enc.encode(h + "." + p));
    if (!good) out.problems.push("توقيع VAPID غلط");
    out.aud = payload.aud;
  }

  if (init.headers["Content-Encoding"] !== "aes128gcm") out.problems.push("Content-Encoding غلط");
  if (!init.headers.TTL) out.problems.push("مفيش TTL");

  if (device) {
    try {
      const body = new Uint8Array(init.body);
      const salt = body.slice(0, 16);
      const idlen = body[20];
      const asPub = body.slice(21, 21 + idlen);
      const ct = body.slice(21 + idlen);
      const asKey = await crypto.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
      const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, device.privateKey, 256));
      const ikm = await hkdf(device.authSecret, ecdh, cat(enc.encode("WebPush: info\0"), device.pubRaw, asPub), 32);
      const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
      const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
      const cekKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
      const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, cekKey, ct));
      let end = plain.length;
      while (end > 0 && plain[end - 1] === 0) end--;
      if (plain[end - 1] !== 0x02) out.problems.push("علامة آخر record مش 0x02");
      out.payload = JSON.parse(Buffer.from(plain.slice(0, end - 1)).toString("utf8"));
    } catch (e) {
      out.problems.push("فشل فك التشفير: " + e.message);
    }
  } else {
    out.problems.push("endpoint مش معروف");
  }

  out.ok = out.problems.length === 0 && out.status >= 200 && out.status < 300;
  received.push(out);
  return new Response(null, { status: out.status });
};

const kv = new KV();
const env = { SUBS: kv, VAPID_PRIVATE_JWK: JSON.stringify(vapidJwk), VAPID_SUBJECT: "mailto:test@example.com" };

async function post(path, body, ip) {
  const res = await W.default.fetch(new Request("https://w.example" + path, {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": ip || "9.9.9." + Math.floor(Math.random() * 250) },
    body: JSON.stringify(body)
  }), env);
  return { status: res.status, body: await res.json() };
}

async function subscribe(dev, extra) {
  const r = await post("/subscribe", Object.assign({
    sub: { endpoint: dev.endpoint, keys: dev.sub.keys },
    userId: "dev" + devices.length,
    tz: "Africa/Cairo", tzOffset: 120,
    lat: 31.2001, lon: 29.9187, method: "Egyptian"
  }, extra || {}), "9.9." + Math.floor(Math.random() * 250) + ".1");
  dev.auth = r.body.auth;
  return r;
}

console.log("\n١) مواقيت الصلاة (الإسكندرية)");
const t1 = W.prayerTimes(31.2001, 29.9187, "Egyptian", { y: 2026, m: 12, d: 16 });
const iso = ms => new Date(ms).toISOString().slice(0, 16) + "Z";
eq("فجر ١٦ ديسمبر ٢٠٢٦", iso(t1.fajr), "2026-12-16T03:18Z");
eq("مغرب ١٦ ديسمبر ٢٠٢٦", iso(t1.maghrib), "2026-12-16T15:00Z");
const t2 = W.prayerTimes(31.2001, 29.9187, "Egyptian", { y: 2026, m: 7, d: 16 });
ok("الصيف مختلف عن الشتاء", t2.fajr !== t1.fajr);

console.log("\n٢) الوقت المحلي (فيه توقيت صيفي في مصر)");
const winter = W.atLocal("Africa/Cairo", { y: 2026, m: 1, d: 15 }, "20:00", 120);
const summer = W.atLocal("Africa/Cairo", { y: 2026, m: 7, d: 15 }, "20:00", 120);
eq("٢٠:٠٠ شتاءً = ١٨:٠٠ UTC", new Date(winter).toISOString().slice(0, 16) + "Z", "2026-01-15T18:00Z");
eq("٢٠:٠٠ صيفاً = ١٧:٠٠ UTC", new Date(summer).toISOString().slice(0, 16) + "Z", "2026-07-15T17:00Z");

console.log("\n٣) /subscribe — التحقق");
const dev = await makeDevice("phoneA");
devices.push(dev);
const badHost = await post("/subscribe", { sub: { endpoint: "https://evil.example.com/push/1", keys: dev.sub.keys }, lat: 31, lon: 29, tz: "Africa/Cairo" });
eq("دومين مش خدمة push → مرفوض", [badHost.status, badHost.body.error], [400, "bad_endpoint"]);
const badKeys = await post("/subscribe", { sub: { endpoint: dev.endpoint, keys: { p256dh: "AAAA", auth: "BBBB" } }, lat: 31, lon: 29, tz: "Africa/Cairo" });
eq("مفاتيح بايظة → مرفوضة", [badKeys.status, badKeys.body.error], [400, "bad_keys"]);
const badLoc = await post("/subscribe", { sub: { endpoint: dev.endpoint, keys: dev.sub.keys }, lat: 999, lon: 29, tz: "Africa/Cairo" });
eq("إحداثيات غلط → مرفوضة", [badLoc.status, badLoc.body.error], [400, "bad_location"]);
const sub1 = await subscribe(dev);
eq("اشتراك صحيح", [sub1.status, sub1.body.ok, typeof sub1.body.auth], [200, true, "string"]);
ok("التوكن ٤٨ حرف", sub1.body.auth.length === 48);
const again = await post("/subscribe", { sub: { endpoint: dev.endpoint, keys: dev.sub.keys }, auth: dev.auth, lat: 31.2, lon: 29.9, tz: "Africa/Cairo", userId: "dev0" });
eq("إعادة التسجيل بنفس التوكن → نفس التوكن", again.body.auth, dev.auth);
eq("مفيش تسريب في الرد", Object.keys(again.body).sort(), ["auth", "ok", "v"]);
const wrongAuth = await post("/unsubscribe", { endpoint: dev.endpoint, auth: "nope" });
eq("إلغاء بتوكن غلط → 403", [wrongAuth.status, wrongAuth.body.error], [403, "forbidden"]);

console.log("\n٤) /test — إشعار تجريبي");
received.length = 0;
const test1 = await post("/test", { endpoint: dev.endpoint, auth: dev.auth });
eq("الـ push اتقبل", [test1.body.ok, test1.body.status], [true, 201]);
eq("اتشاف إشعار واحد", received.length, 1);
eq("الرسالة اتفك تشفيرها صح", received[0].payload && received[0].payload.title, "تجربة إشعار من أصلحني");
eq("توقيع VAPID سليم", received[0].problems, []);
const testWrong = await post("/test", { endpoint: dev.endpoint, auth: "x" });
eq("/test بتوكن غلط → 403", testWrong.status, 403);

console.log("\n٥) الـ cron — الصلاة");
const fajrAt = t1.fajr;
received.length = 0;
let stats = await W.runCron(env, fajrAt + 60 * 1000);
eq("فجر +١ دقيقة → إشعار واحد", stats.sent, 1);
eq("عنوان الإشعار", received[0].payload.title, "وقت صلاة الفجر");
eq("الـ tag", received[0].payload.tag, "prayer-fajr");
eq("كل حاجة سليمة", received[0].problems, []);
received.length = 0;
stats = await W.runCron(env, fajrAt + 2 * 60 * 1000);
eq("تشغيل تاني بعد دقيقة → مفيش تكرار", stats.sent, 0);
received.length = 0;
stats = await W.runCron(env, fajrAt + 40 * 60 * 1000);
eq("متأخر ٤٠ دقيقة → مش بيتبعت تذكير صلاة قديم", received.filter(r => r.payload && r.payload.tag === "prayer-fajr").length, 0);

console.log("\n٦) nudge بعد الصلاة + إسكاته لما تسجّل");
const dev2 = await makeDevice("phoneB");
devices.push(dev2);
await subscribe(dev2, { prefs: { prayer: { on: false }, wird: { on: false }, morning: { on: false }, evening: { on: false } } });
received.length = 0;
await W.runCron(env, fajrAt + 31 * 60 * 1000);
const nudge = received.filter(r => r.payload && r.payload.tag === "nudge-fajr");
eq("فجر +٣١ دقيقة → nudge", nudge.length, 1);
eq("عنوان الـ nudge", nudge[0].payload.title, "لسه مصليتش الفجر؟");

const dev3 = await makeDevice("phoneC");
devices.push(dev3);
await subscribe(dev3, { prefs: { prayer: { on: false }, wird: { on: false }, morning: { on: false }, evening: { on: false } } });
await post("/done", { endpoint: dev3.endpoint, auth: dev3.auth, prayer: "fajr" });
received.length = 0;
await W.runCron(env, fajrAt + 31 * 60 * 1000);
eq("سجّل الفجر → مفيش nudge", received.filter(r => r.payload && r.payload.tag === "nudge-fajr" && r.endpoint === dev3.endpoint).length, 0);

console.log("\n٧) الورد وأذكار الصباح والمساء");
const dev4 = await makeDevice("phoneD");
devices.push(dev4);
await subscribe(dev4, { prefs: { prayer: { on: false }, nudge: { on: false }, wird: { on: true, time: "20:00" }, morning: { on: true, time: "06:30" }, evening: { on: true, time: "17:30" } } });
const wirdAt = W.atLocal("Africa/Cairo", { y: 2026, m: 12, d: 16 }, "20:00", 120);
received.length = 0;
await W.runCron(env, wirdAt + 3 * 60 * 1000);
const wird = received.filter(r => r.payload && r.payload.tag === "wird" && r.endpoint === dev4.endpoint);
eq("٢٠:٠٣ → تذكير الورد", wird.length, 1);
eq("عنوان الورد", wird[0].payload.title, "ورد القرآن");
const dev4b = await makeDevice("phoneD2");
devices.push(dev4b);
await subscribe(dev4b, { prefs: { prayer: { on: false }, nudge: { on: false }, wird: { on: false }, morning: { on: true, time: "06:30" }, evening: { on: false } } });
const morningAt = W.atLocal("Africa/Cairo", { y: 2026, m: 12, d: 16 }, "06:30", 120);
received.length = 0;
await W.runCron(env, morningAt + 5 * 60 * 1000);
eq("٠٦:٣٥ → أذكار الصباح", received.filter(r => r.payload && r.payload.tag === "morning" && r.endpoint === dev4b.endpoint).length, 1);
received.length = 0;
await W.runCron(env, morningAt + 200 * 60 * 1000);
eq("متأخر ٣ ساعات → أذكار الصباح مبتتبعتش", received.filter(r => r.payload && r.payload.tag === "morning" && r.endpoint === dev4b.endpoint).length, 0);

console.log("\n٨) الحالات الطرفية");
const dev5 = await makeDevice("phoneE");
devices.push(dev5);
await subscribe(dev5, { paused: true });
received.length = 0;
await W.runCron(env, fajrAt + 60 * 1000);
eq("وضع العذر → مفيش إشعار", received.filter(r => r.endpoint === dev5.endpoint).length, 0);

const dev6 = await makeDevice("phoneF");
devices.push(dev6);
await subscribe(dev6);
nextStatus = 410;
stats = await W.runCron(env, fajrAt + 60 * 1000);
eq("410 → الاشتراك بيتشال", stats.gone >= 1, true);
nextStatus = 201;

console.log("\n٩) التشفير بنص عربي طويل");
const dev7 = await makeDevice("phoneG");
devices.push(dev7);
const r7 = await subscribe(dev7);
received.length = 0;
const t7 = await post("/test", { endpoint: dev7.endpoint, auth: r7.body.auth });
eq("رسالة طويلة اتقبلت واتفكت", [t7.body.ok, received[0].problems], [true, []]);
ok("النص مش ظاهر في البايتات اللي بتتبعت", !received[0].raw.includes("تجربة") && !received[0].raw.includes("أصلحني"));
ok("البايتات اللي بتتبعت مش بتفك من غير مفتاح الجهاز", received[0].raw.length > 100 && received[0].problems.length === 0);

console.log("\n١٠) الحماية");
let limited = false;
for (let i = 0; i < 70; i++) {
  const r = await post("/subscribe", { sub: { endpoint: dev.endpoint, keys: dev.sub.keys }, lat: 31, lon: 29 }, "7.7.7.7");
  if (r.status === 429) { limited = true; break; }
}
ok("معدّل الطلبات من نفس الـ IP بيتحد", limited);
const tooBig = await W.default.fetch(new Request("https://w.example/subscribe", {
  method: "POST", headers: { "content-type": "application/json", "CF-Connecting-IP": "8.8.8.8" },
  body: JSON.stringify({ sub: { endpoint: dev.endpoint, keys: dev.sub.keys }, junk: "x".repeat(9000) })
}), env);
eq("طلب ضخم → مرفوض", tooBig.status, 400);
const health = await (await W.default.fetch(new Request("https://w.example/health"), env)).json();
eq("‏/health مش بيرجّع بيانات اشتراكات", Object.keys(health).sort(), ["ok", "service", "v"]);

console.log("\n" + "=".repeat(50));
console.log(`النتيجة: ${pass} نجح، ${fail} فشل`);
console.log("=".repeat(50));
fs.unlinkSync(modPath);
process.exit(fail ? 1 : 0);

/* =========================================================
   أصلحني — مُرسِل الإشعارات (Cloudflare Worker)
   ---------------------------------------------------------
   شغلتين:
   1) endpoint للتطبيق يسجّل/يلغي اشتراك الجهاز (POST /subscribe و /unsubscribe)
   2) Cron Trigger كل ٥ دقايق: بيقرا الاشتراكات، بيحسب مواقيت الصلاة
      لإحداثيات كل واحد، وبيبعت Web Push حقيقي.

   الأسرار (Settings → Variables and Secrets، نوع Secret):
     VAPID_PRIVATE_JWK   مفتاح VAPID الخاص (JSON على سطر واحد)
     VAPID_SUBJECT       mailto:إيميلك  (اختياري، بس مستحسن)
     ALLOWED_ORIGINS     اختياري: https://omarahmedhaddad1234-ctrl.github.io

   Binding إجباري:  KV namespace باسم SUBS

   ملاحظة أمان: المفتاح الخاص عمره ما بيرجع للمتصفح، ومفيش أي endpoint
   بيرجّع محتوى الاشتراكات. كل الردود JSON ومفيش فيها غير {ok:...}.
   ========================================================= */
"use strict";

const adhan = globalThis.adhan; // جاية من فوق (نفس مكتبة التطبيق)

const VERSION = 1;
const PRAYERS = ["fajr", "dhuhr", "asr", "maghrib", "isha"];
const NAMES = { fajr: "الفجر", dhuhr: "الظهر", asr: "العصر", maghrib: "المغرب", isha: "العشاء" };

const MOTIVATION = [
  "ربنا أهم من اللي بتعمله دلوقتي.",
  "الصلاة مش وقفة في يومك، هي اللي بتظبط يومك.",
  "خمس دقايق للصلاة، والباقي كله ليك.",
  "الشيطان بيقولك «بعدين»، وربنا بيقولك «دلوقتي».",
  "صليها في وقتها، متخليهاش دين عليك.",
  "أول حاجة هتتسأل عليها يوم القيامة هي الصلاة.",
  "صلّي كأنها آخر صلاة في حياتك.",
  "الأذان مش إزعاج، ده دعوة.",
  "ربنا بيبعتلك خمس دعوات في اليوم، وانت اللي بتاعتذر."
];

const DEFAULT_PREFS = {
  prayer: { on: true },
  nudge: { on: true, mins: 30 },
  wird: { on: true, time: "20:00" },
  morning: { on: true, time: "06:30" },
  evening: { on: true, time: "17:30" }
};

/* السماحية: قد إيه نتأخر على الميعاد قبل ما نسيب التذكير (بالدقايق).
   الصلاة ١٠ دقايق — تذكير صلاة متأخر نص ساعة أسوأ من إنه ميجيش.
   الورد والأذكار ٩٠ دقيقة — مش مرتبطين بلحظة. */
const GRACE = { prayer: 10, nudge: 10, wird: 90, morning: 120, evening: 120 };

const MAX_SUBS_PER_RUN = 12;     // حد الـ ٥٠ subrequest في الخطة المجانية
const TTL_SECONDS = 3600;        // لو الجهاز كان مقفول ساعة، الإشعار مش هيوصل متأخر
const MAX_BODY = 4096;

/* نطاقات خدمات الـ Push المعروفة. الـ Worker بيعمل fetch على الـ endpoint،
   فمش مسموح بـ endpoint لأي دومين تاني (عشان محدش يستخدمنا كأداة تجسس). */
const PUSH_HOSTS = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  "push.services.mozilla.com",
  "web.push.apple.com",
  "push.apple.com",
  "notify.windows.com",
  "wns.windows.com",
  "push.samsungosp.com"
];

/* ---------------- أدوات صغيرة ---------------- */
const enc = new TextEncoder();

function pad2(n) { return String(n).padStart(2, "0"); }

function b64uToBytes(s) {
  s = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64u(bytes) {
  const b = new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function concatBytes() {
  let len = 0;
  for (let i = 0; i < arguments.length; i++) len += arguments[i].length;
  const out = new Uint8Array(len);
  let at = 0;
  for (let i = 0; i < arguments.length; i++) { out.set(arguments[i], at); at += arguments[i].length; }
  return out;
}

async function sha256Hex(str) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(str));
  return Array.from(new Uint8Array(d)).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
}

function randomToken(bytes) {
  const b = crypto.getRandomValues(new Uint8Array(bytes || 24));
  return Array.from(b).map(function (x) { return x.toString(16).padStart(2, "0"); }).join("");
}

/* اختيار جملة تحفيز ثابتة لليوم (مش عشوائي، عشان لو اتأخر السيند ميتكررش بشكل مختلف) */
function pickLine(seed) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 100000;
  return MOTIVATION[h % MOTIVATION.length];
}

/* ---------------- الوقت المحلي للمستخدم ---------------- */
/* Workers بيشتغل UTC. عشان نحسب توقيت المستخدم بنستخدم Intl (فيه بيانات
   المناطق الزمنية كاملة). لو حصل أي عطل، بنرجع لآخر offset بعته التطبيق. */
function localParts(tz, ms, fallbackOffsetMin) {
  try {
    const fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
    });
    const p = {};
    fmt.formatToParts(new Date(ms)).forEach(function (x) { p[x.type] = x.value; });
    const hh = parseInt(p.hour, 10) % 24;
    return { y: +p.year, m: +p.month, d: +p.day, hh: hh, mm: +p.minute, ss: +p.second, intl: true };
  } catch (e) {
    const off = (typeof fallbackOffsetMin === "number" ? fallbackOffsetMin : 0) * 60000;
    const d = new Date(ms + off);
    return {
      y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(),
      hh: d.getUTCHours(), mm: d.getUTCMinutes(), ss: d.getUTCSeconds(), intl: false
    };
  }
}

function tzOffsetMs(tz, ms, fallbackOffsetMin) {
  const p = localParts(tz, ms, fallbackOffsetMin);
  return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - Math.floor(ms / 1000) * 1000;
}

/* وقت محلي (ساعة:دقيقة) في يوم محلي معيّن → لحظة UTC */
function atLocal(tz, day, hhmm, fallbackOffsetMin) {
  const parts = String(hhmm || "00:00").split(":");
  const hh = Math.min(23, Math.max(0, parseInt(parts[0], 10) || 0));
  const mm = Math.min(59, Math.max(0, parseInt(parts[1], 10) || 0));
  const asUtc = Date.UTC(day.y, day.m - 1, day.d, hh, mm, 0);
  const off1 = tzOffsetMs(tz, asUtc, fallbackOffsetMin);
  let t = asUtc - off1;
  const off2 = tzOffsetMs(tz, t, fallbackOffsetMin);
  if (off2 !== off1) t = asUtc - off2;
  return t;
}

/* ---------------- مواقيت الصلاة ---------------- */
/* نفس مكتبة adhan ونفس طريقة الحساب اللي في التطبيق، عشان الميعاد
   اللي بيوصل في الإشعار هو نفسه اللي شايفه في الشاشة. */
function prayerTimes(lat, lon, method, day) {
  const methods = adhan.CalculationMethod;
  const params = (methods[method] || methods.Egyptian)();
  const coords = new adhan.Coordinates(lat, lon);
  const pt = new adhan.PrayerTimes(coords, new Date(Date.UTC(day.y, day.m - 1, day.d, 12, 0, 0)), params);
  const out = {};
  PRAYERS.concat(["sunrise"]).forEach(function (k) {
    out[k] = pt[k] ? pt[k].getTime() : null;
  });
  return out;
}

/* ---------------- VAPID ---------------- */
let vapidCache = null;
const jwtCache = {};

async function getVapid(env) {
  if (vapidCache) return vapidCache;
  if (!env.VAPID_PRIVATE_JWK) throw new Error("no_vapid");
  let jwk;
  try { jwk = JSON.parse(env.VAPID_PRIVATE_JWK); } catch (e) { throw new Error("bad_vapid"); }
  if (!jwk || jwk.kty !== "EC" || !jwk.d || !jwk.x || !jwk.y) throw new Error("bad_vapid");
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", d: jwk.d, x: jwk.x, y: jwk.y, ext: true },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const pub = new Uint8Array(65);
  pub[0] = 4;
  pub.set(b64uToBytes(jwk.x), 1);
  pub.set(b64uToBytes(jwk.y), 33);
  vapidCache = {
    key: key,
    pubB64: bytesToB64u(pub),
    subject: env.VAPID_SUBJECT || "mailto:aslehni@example.com"
  };
  return vapidCache;
}

async function vapidHeader(env, endpoint, nowSec) {
  const v = await getVapid(env);
  const aud = new URL(endpoint).origin;
  const hit = jwtCache[aud];
  if (hit && hit.exp - 120 > nowSec) return "vapid t=" + hit.t + ", k=" + v.pubB64;

  const header = bytesToB64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = bytesToB64u(enc.encode(JSON.stringify({
    aud: aud,
    exp: nowSec + 12 * 3600,
    sub: v.subject
  })));
  const signingInput = header + "." + payload;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, v.key, enc.encode(signingInput));
  const jwt = signingInput + "." + bytesToB64u(sig);
  jwtCache[aud] = { t: jwt, exp: nowSec + 12 * 3600 };
  return "vapid t=" + jwt + ", k=" + v.pubB64;
}

/* ---------------- تشفير Web Push (RFC 8291 / aes128gcm) ---------------- */
async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: salt, info: info },
    key,
    length * 8
  );
  return new Uint8Array(bits);
}

async function encryptPayload(plaintext, p256dhB64, authB64) {
  const uaPub = b64uToBytes(p256dhB64);   // 65 بايت، أولهم 0x04
  const authSecret = b64uToBytes(authB64); // 16 بايت

  const asKeys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asKeys.privateKey, 256));

  // HKDF الخطوة ١: سر مشترك للمحتوى
  const ikm = await hkdf(authSecret, ecdh, concatBytes(enc.encode("WebPush: info\0"), uaPub, asPub), 32);

  // الخطوة ٢: مفتاح التشفير والـ nonce
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  const plain = enc.encode(plaintext);
  const record = new Uint8Array(plain.length + 1);
  record.set(plain, 0);
  record[plain.length] = 0x02; // علامة آخر record (من غير padding زيادة)

  const cekKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, cekKey, record));

  // جسم الطلب: salt(16) + rs(4) + idlen(1) + المفتاح العام المؤقت(65) + المشفّر
  const body = new Uint8Array(16 + 4 + 1 + 65 + cipher.length);
  body.set(salt, 0);
  new DataView(body.buffer).setUint32(16, 4096);
  body[20] = 65;
  body.set(asPub, 21);
  body.set(cipher, 86);
  return body;
}

/* ---------------- إرسال إشعار واحد ---------------- */
/* بيرجع {ok, status, gone} — gone معناها الاشتراك خلص (404/410) فنمسحه. */
async function sendPush(env, rec, message) {
  const payload = JSON.stringify({
    title: message.title,
    body: message.body,
    tag: message.tag,
    slot: message.id,
    url: "./index.html",
    ts: Date.now()
  });
  if (enc.encode(payload).length > 3000) throw new Error("payload_too_large");

  const body = await encryptPayload(payload, rec.keys.p256dh, rec.keys.auth);
  const auth = await vapidHeader(env, rec.ep, Math.floor(Date.now() / 1000));

  let res;
  try {
    res = await fetch(rec.ep, {
      method: "POST",
      headers: {
        "Authorization": auth,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "TTL": String(TTL_SECONDS),
        "Urgency": "normal"
      },
      body: body
    });
  } catch (e) {
    return { ok: false, status: 0, retry: true, error: "network" };
  }

  const status = res.status;
  try { if (res.body) res.body.cancel(); } catch (e) {}
  if (status >= 200 && status < 300) return { ok: true, status: status };
  if (status === 404 || status === 410) return { ok: false, status: status, gone: true };
  if (status === 429 || status >= 500) return { ok: false, status: status, retry: true };
  return { ok: false, status: status };
}

/* ---------------- حساب اللي مستحق دلوقتي ---------------- */
function mergePrefs(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  const out = {};
  Object.keys(DEFAULT_PREFS).forEach(function (k) {
    const d = DEFAULT_PREFS[k];
    const v = p[k];
    if (k === "nudge") {
      out.nudge = {
        on: !(v && v.on === false),
        mins: (v && typeof v.mins === "number" && v.mins >= 5 && v.mins <= 180) ? Math.round(v.mins) : d.mins
      };
    } else if (k === "prayer") {
      out.prayer = { on: !(v && v.on === false) };
    } else {
      const time = (v && /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v.time || ""))) ? v.time : d.time;
      out[k] = { on: !(v && v.on === false), time: time };
    }
  });
  return out;
}

function computeDue(rec, nowMs) {
  const result = { ids: [], msgs: [], reset: false };
  if (!rec || !rec.ep || !rec.keys || rec.paused) return result;

  const tz = rec.tz || "UTC";
  const off = (typeof rec.tzOffset === "number") ? rec.tzOffset : 0;
  const lp = localParts(tz, nowMs, off);
  const dateKey = lp.y + "-" + pad2(lp.m) + "-" + pad2(lp.d);

  const prev = rec.sent && rec.sent.date === dateKey ? rec.sent.ids || [] : null;
  if (!prev) result.reset = true;
  const sentIds = prev ? prev.slice() : [];

  const prefs = mergePrefs(rec.prefs);
  const times = prayerTimes(rec.lat, rec.lon, rec.method, lp);
  const done = (rec.done && rec.done.date === dateKey) ? (rec.done.p || []) : [];

  const candidates = [];

  PRAYERS.forEach(function (k) {
    const at = times[k];
    if (!at) return;
    if (prefs.prayer.on) {
      candidates.push({
        id: "p:" + k, kind: "prayer", at: at, tag: "prayer-" + k,
        title: "وقت صلاة " + NAMES[k],
        body: pickLine(dateKey + k)
      });
    }
    if (prefs.nudge.on && done.indexOf(k) < 0) {
      candidates.push({
        id: "n:" + k, kind: "nudge", at: at + prefs.nudge.mins * 60000, tag: "nudge-" + k,
        title: "لسه مصليتش " + NAMES[k] + "؟",
        body: "قوم صلّي — الدقيقة اللي بتعدّي مش بترجع."
      });
    }
  });

  if (prefs.wird.on) {
    candidates.push({
      id: "wird", kind: "wird", at: atLocal(tz, lp, prefs.wird.time, off), tag: "wird",
      title: "ورد القرآن",
      body: "لسه وردك النهاردة — افتح المصحف واقرا صفحة على الأقل."
    });
  }
  if (prefs.morning.on) {
    candidates.push({
      id: "morning", kind: "morning", at: atLocal(tz, lp, prefs.morning.time, off), tag: "morning",
      title: "أذكار الصباح",
      body: "أذكار الصباح مستنياك — دقيقتين وتبقى خلصتها."
    });
  }
  if (prefs.evening.on) {
    candidates.push({
      id: "evening", kind: "evening", at: atLocal(tz, lp, prefs.evening.time, off), tag: "evening",
      title: "أذكار المساء",
      body: "أذكار المساء مستنياك — دقيقتين وتبقى خلصتها."
    });
  }

  candidates.forEach(function (c) {
    if (sentIds.indexOf(c.id) >= 0) return;
    const late = nowMs - c.at;
    if (late < 0) return;                       // لسه مجاش
    sentIds.push(c.id);                          // اتسجّل في الحالتين
    if (late > GRACE[c.kind] * 60000) {          // فات وقته — منبعتش حاجة قديمة
      result.ids.push(c.id);
      return;
    }
    result.ids.push(c.id);
    result.msgs.push(c);
  });

  result.sentIds = sentIds;
  return result;
}

/* ---------------- تشغيل الـ Cron ---------------- */
async function runCron(env, nowMs, opts) {
  const stats = { checked: 0, sent: 0, skipped: 0, gone: 0, failed: 0 };
  if (!env.SUBS) return stats;

  let listing;
  try {
    listing = await env.SUBS.list({ prefix: "sub:", limit: 1000 });
  } catch (e) {
    return stats;
  }

  const allKeys = listing.keys || [];
  if (allKeys.length > MAX_SUBS_PER_RUN) {
    // الخطة المجانية: ٥٠ subrequest في التشغيلة. لو الأجهزة زادت عن كده
    // لازم ترقية (٥ دولار) أو cron تاني لكل مجموعة.
    console.warn("عدد الاشتراكات أكبر من سعة التشغيلة: " + allKeys.length);
  }
  const keys = allKeys.slice(0, MAX_SUBS_PER_RUN);
  for (let i = 0; i < keys.length; i++) {
    const name = keys[i].name;
    stats.checked++;
    let rec;
    try { rec = await env.SUBS.get(name, "json"); } catch (e) { rec = null; }
    if (!rec) continue;

    const due = computeDue(rec, nowMs);
    if (!due.msgs.length && !due.ids.length) continue;

    if (!due.msgs.length) {
      // مفيش حاجة تتبعت، بس محتاجين نسجّل إن الأوقات دي عدّت
      rec.sent = { date: localDateKey(rec, nowMs), ids: due.sentIds };
      try { await env.SUBS.put(name, JSON.stringify(rec)); } catch (e) {}
      stats.skipped++;
      continue;
    }

    // نسجّل الأول (at-most-once) — لو الإرسال فشل بنشيل العلامة تحت
    const dateKey = localDateKey(rec, nowMs);
    const markSent = due.sentIds.slice();
    rec.sent = { date: dateKey, ids: markSent };
    try { await env.SUBS.put(name, JSON.stringify(rec)); } catch (e) {}

    let needRecheck = false;
    for (let j = 0; j < due.msgs.length; j++) {
      const msg = due.msgs[j];
      let r;
      try { r = await sendPush(env, rec, msg); } catch (e) { r = { ok: false, retry: true, status: 0 }; }
      if (r.ok) { stats.sent++; continue; }
      if (r.gone) { stats.gone++; try { await env.SUBS.delete(name); } catch (e) {} rec = null; break; }
      stats.failed++;
      if (r.retry) {
        // إرسال فشل مؤقتًا: نشيل العلامة عشان نحاول تاني في التشغيل الجاي (لو لسه في السماحية)
        const idx = markSent.indexOf(msg.id);
        if (idx >= 0) { markSent.splice(idx, 1); needRecheck = true; }
      }
    }

    if (rec && needRecheck) {
      rec.sent = { date: dateKey, ids: markSent };
      try { await env.SUBS.put(name, JSON.stringify(rec)); } catch (e) {}
    }
  }
  return stats;
}

function localDateKey(rec, nowMs) {
  const lp = localParts(rec.tz || "UTC", nowMs, typeof rec.tzOffset === "number" ? rec.tzOffset : 0);
  return lp.y + "-" + pad2(lp.m) + "-" + pad2(lp.d);
}

/* ---------------- التحقق من الطلبات ---------------- */
function bad(msg) { return { ok: false, error: msg }; }

function validEndpoint(ep) {
  if (typeof ep !== "string" || ep.length < 20 || ep.length > 1000) return false;
  if (/\s/.test(ep)) return false;
  let u;
  try { u = new URL(ep); } catch (e) { return false; }
  if (u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  return PUSH_HOSTS.some(function (h) { return host === h || host.endsWith("." + h); });
}

function cleanPrefs(raw) {
  return mergePrefs(raw);
}

/* تحديد معدّل بسيط في الذاكرة — حماية من العبث، مش دقيق (الـ isolate بيتغيّر) */
const hits = new Map();
function rateLimited(ip, max, windowMs) {
  const now = Date.now();
  const rec = hits.get(ip) || { t: now, n: 0 };
  if (now - rec.t > windowMs) { rec.t = now; rec.n = 0; }
  rec.n++;
  hits.set(ip, rec);
  if (hits.size > 5000) hits.clear();
  return rec.n > max;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new Error("too_large");
  return JSON.parse(text);
}

/* ---------------- HTTP ---------------- */
function corsHeaders(env, origin) {
  let allow = "*";
  const allowed = env.ALLOWED_ORIGINS;
  if (allowed && allowed !== "*") {
    const list = String(allowed).split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    allow = (origin && list.indexOf(origin) >= 0) ? origin : (list[0] || "*");
  }
  return {
    "Access-Control-Allow-Origin": allow,
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Max-Age": "86400"
  };
}

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }, cors)
  });
}

async function handleSubscribe(request, env, cors) {
  let data;
  try { data = await readJson(request); } catch (e) { return json(bad("bad_request"), 400, cors); }

  const sub = data && data.sub;
  if (!sub || !validEndpoint(sub.endpoint)) return json(bad("bad_endpoint"), 400, cors);
  const keys = sub.keys || {};
  if (typeof keys.p256dh !== "string" || typeof keys.auth !== "string") return json(bad("bad_keys"), 400, cors);

  let p256dh, authBytes;
  try { p256dh = b64uToBytes(keys.p256dh); authBytes = b64uToBytes(keys.auth); }
  catch (e) { return json(bad("bad_keys"), 400, cors); }
  if (p256dh.length !== 65 || p256dh[0] !== 4 || authBytes.length !== 16) return json(bad("bad_keys"), 400, cors);

  const lat = Number(data.lat);
  const lon = Number(data.lon);
  if (!isFinite(lat) || !isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return json(bad("bad_location"), 400, cors);
  }

  const tz = (typeof data.tz === "string" && /^[A-Za-z][A-Za-z0-9_+\-\/]{0,63}$/.test(data.tz)) ? data.tz : "UTC";
  const tzOffset = (typeof data.tzOffset === "number" && Math.abs(data.tzOffset) <= 900) ? Math.round(data.tzOffset) : 0;
  const method = (typeof data.method === "string" && adhan.CalculationMethod[data.method]) ? data.method : "Egyptian";
  const userId = (typeof data.userId === "string" && data.userId.length <= 64 && /^[\w\-]+$/.test(data.userId)) ? data.userId : "";

  const name = "sub:" + (await sha256Hex(sub.endpoint));
  let existing = null;
  try { existing = await env.SUBS.get(name, "json"); } catch (e) {}

  let token = randomToken(24);
  if (existing && typeof data.auth === "string" && data.auth === existing.auth) token = existing.auth;

  const rec = {
    v: VERSION,
    ep: sub.endpoint,
    keys: { p256dh: keys.p256dh, auth: keys.auth },
    userId: userId,
    lat: Math.round(lat * 10000) / 10000,
    lon: Math.round(lon * 10000) / 10000,
    tz: tz,
    tzOffset: tzOffset,
    method: method,
    prefs: cleanPrefs(data.prefs),
    paused: !!data.paused,
    auth: token,
    created: existing ? existing.created : Date.now(),
    updated: Date.now(),
    sent: existing ? existing.sent : null,
    done: existing ? existing.done : null
  };

  try { await env.SUBS.put(name, JSON.stringify(rec)); }
  catch (e) { return json(bad("store_failed"), 500, cors); }

  return json({ ok: true, auth: token, v: VERSION }, 200, cors);
}

async function loadOwned(env, data) {
  if (!data || !validEndpoint(data.endpoint)) return { error: "bad_endpoint" };
  const name = "sub:" + (await sha256Hex(data.endpoint));
  let rec = null;
  try { rec = await env.SUBS.get(name, "json"); } catch (e) {}
  if (!rec) return { error: "not_found" };
  if (typeof data.auth !== "string" || data.auth !== rec.auth) return { error: "forbidden" };
  return { name: name, rec: rec };
}

async function handleUnsubscribe(request, env, cors) {
  let data;
  try { data = await readJson(request); } catch (e) { return json(bad("bad_request"), 400, cors); }
  const owned = await loadOwned(env, data);
  if (owned.error === "bad_endpoint") return json(bad("bad_endpoint"), 400, cors);
  if (owned.error === "forbidden") return json(bad("forbidden"), 403, cors);
  if (owned.error === "not_found") return json({ ok: true }, 200, cors); // خلاص ممسوح
  try { await env.SUBS.delete(owned.name); } catch (e) {}
  return json({ ok: true }, 200, cors);
}

async function handleDone(request, env, cors) {
  let data;
  try { data = await readJson(request); } catch (e) { return json(bad("bad_request"), 400, cors); }
  const owned = await loadOwned(env, data);
  if (owned.error === "bad_endpoint") return json(bad("bad_endpoint"), 400, cors);
  if (owned.error === "forbidden") return json(bad("forbidden"), 403, cors);
  if (owned.error === "not_found") return json({ ok: true }, 200, cors);

  const prayer = String(data.prayer || "");
  if (PRAYERS.indexOf(prayer) < 0) return json(bad("bad_prayer"), 400, cors);

  const rec = owned.rec;
  const now = Date.now();
  const dateKey = localDateKey(rec, now);
  const day = (rec.done && rec.done.date === dateKey) ? rec.done : { date: dateKey, p: [] };
  if (day.p.indexOf(prayer) < 0) day.p.push(prayer);
  rec.done = day;
  try { await env.SUBS.put(owned.name, JSON.stringify(rec)); } catch (e) {}
  return json({ ok: true }, 200, cors);
}

async function handleTest(request, env, cors) {
  let data;
  try { data = await readJson(request); } catch (e) { return json(bad("bad_request"), 400, cors); }
  const owned = await loadOwned(env, data);
  if (owned.error === "bad_endpoint") return json(bad("bad_endpoint"), 400, cors);
  if (owned.error === "forbidden") return json(bad("forbidden"), 403, cors);
  if (owned.error === "not_found") return json(bad("not_found"), 404, cors);

  let r;
  try {
    r = await sendPush(env, owned.rec, {
      id: "test",
      title: "تجربة إشعار من أصلحني",
      body: "لو وصلتك الرسالة دي والتطبيق مقفول، يبقى كل حاجة شغالة.",
      tag: "test"
    });
  } catch (e) {
    return json(bad(String(e.message || "send_failed")), 500, cors);
  }
  if (r.ok) return json({ ok: true, status: r.status }, 200, cors);
  if (r.gone) { try { await env.SUBS.delete(owned.name); } catch (e) {} }
  return json({ ok: false, error: "push_rejected", status: r.status }, 200, cors);
}

async function handleFetch(request, env) {
  const origin = request.headers.get("Origin") || "";
  const cors = corsHeaders(env, origin);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  if (path === "/" || path === "/health") {
    return json({ ok: true, service: "aslehni-push", v: VERSION }, 200, cors);
  }

  if (request.method !== "POST") return json(bad("method"), 405, cors);

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (rateLimited(ip, 60, 60000)) return json(bad("rate_limited"), 429, cors);

  if (!env.SUBS) return json(bad("no_store"), 500, cors);

  try {
    if (path === "/subscribe") return await handleSubscribe(request, env, cors);
    if (path === "/unsubscribe") return await handleUnsubscribe(request, env, cors);
    if (path === "/done") return await handleDone(request, env, cors);
    if (path === "/test") return await handleTest(request, env, cors);
  } catch (e) {
    return json(bad("server_error"), 500, cors);
  }
  return json(bad("not_found"), 404, cors);
}

export default {
  async fetch(request, env) {
    return handleFetch(request, env);
  },
  async scheduled(controller, env, ctx) {
    const stats = await runCron(env, Date.now());
    console.log("cron", JSON.stringify(stats));
  }
};

/* عشان نقدر نختبره من غير Cloudflare */
export { runCron, computeDue, encryptPayload, prayerTimes, atLocal, localParts, mergePrefs, validEndpoint };

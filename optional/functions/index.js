/* =========================================================
   سيرفر اختياري لأصلحني — متجربش على مشروع حقيقي
   ========================================================= */
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const adhan = require("adhan");

admin.initializeApp();
const db = admin.firestore();

const GEMINI_KEY = defineSecret("GEMINI_API_KEY");

const PRAYERS = ["fajr", "dhuhr", "asr", "maghrib", "isha"];
const AR = { fajr: "الفجر", dhuhr: "الظهر", asr: "العصر", maghrib: "المغرب", isha: "العشاء" };
const LINES = [
  "ربنا أهم من اللي بتعمله دلوقتي.",
  "أعمالك الصالحة هي اللي هتنور قبرك، مش اللي بتعمله دلوقتي.",
  "خمس دقايق للصلاة، والباقي كله ليك.",
  "الشيطان بيقولك «بعدين»، وربنا بيقولك «دلوقتي».",
  "صليها في وقتها، متخليهاش دين عليك."
];

function timesFor(lat, lon, date) {
  const c = new adhan.Coordinates(lat, lon);
  const p = adhan.CalculationMethod.Egyptian();
  const t = new adhan.PrayerTimes(c, date, p);
  return { fajr: t.fajr, dhuhr: t.dhuhr, asr: t.asr, maghrib: t.maghrib, isha: t.isha };
}

function key(d) {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

exports.prayerPush = onSchedule({ schedule: "every 5 minutes", timeZone: "Africa/Cairo", region: "europe-west1" }, async () => {
  const now = new Date();
  const today = key(now);
  const users = await db.collection("users").get();
  const batch = [];

  for (const doc of users.docs) {
    const u = doc.data();
    if (!u.lat || !u.lon || !Array.isArray(u.fcmTokens) || !u.fcmTokens.length) continue;

    const t = timesFor(u.lat, u.lon, now);
    const daySnap = await doc.ref.collection("days").doc(today).get();
    const tasks = (daySnap.exists && daySnap.data().tasks) || {};

    for (const p of PRAYERS) {
      const start = t[p];
      const mins = (now - start) / 60000;
      if (mins < 0 || mins > 130) continue;
      if (tasks[p]) continue;

      const slot = Math.floor(mins / 15);
      const isStart = mins < 5;
      // نبعت مرة واحدة لكل slot: بنستخدم tag ثابت والعميل بيستبدل
      if (!isStart && slot < 1) continue;
      if (slot > 4) continue;

      const title = isStart ? "وقت صلاة " + AR[p] : "لسه مصليتش " + AR[p] + "؟";
      const body = LINES[Math.floor(Math.random() * LINES.length)];
      batch.push(admin.messaging().sendEachForMulticast({
        tokens: u.fcmTokens,
        notification: { title, body },
        data: { tag: "prayer-" + p + "-" + today + "-" + (isStart ? "start" : slot) },
        android: { priority: "high", notification: { channelId: "aslehni" } }
      }).catch(() => {}));
    }
  }
  await Promise.all(batch);
  console.log("prayerPush done, messages:", batch.length);
});

/* ---------- مساعد الأسئلة (اختياري) ---------- */
exports.aiProxy = onRequest({ secrets: [GEMINI_KEY], cors: true, region: "europe-west1" }, async (req, res) => {
  const q = (req.body && req.body.question) || "";
  if (!q || q.length > 400) { res.status(400).json({ error: "سؤال غير صالح" }); return; }

  const prompt =
    "أنت مساعد بيجاوب على أسئلة دينية إسلامية بالعامية المصرية. " +
    "اعتمد على المذاهب الأربعة والمصادر المعروفة (دار الإفتاء المصرية، الأزهر، إسلام ويب). " +
    "لو المسألة خلافية قول إن فيها خلاف. لو السؤال فيه تفاصيل شخصية (طلاق، ميراث، معاملات مالية) " +
    "متفتيش، وقول له يسأل دار الإفتاء. اكتب إجابة قصيرة (٥ سطور كحد أقصى).\n\nالسؤال: " + q;

  try {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=" + GEMINI_KEY.value(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
    });
    const data = await r.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "مفيش رد، جرب تاني.";
    res.json({
      answer: text,
      sources: [
        { title: "دار الإفتاء المصرية", url: "https://www.dar-alifta.org/ar/" },
        { title: "إسلام ويب — مركز الفتوى", url: "https://www.islamweb.net/ar/" }
      ]
    });
  } catch (e) {
    res.status(500).json({ error: "مش قادر أوصل للموديل" });
  }
});

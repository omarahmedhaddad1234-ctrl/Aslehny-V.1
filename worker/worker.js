/* =========================================================
   أصلحني — بروكسي نور الذكي (Cloudflare Worker)
   ---------------------------------------------------------
   المفتاح بيتخزن هنا كـ Secret على Cloudflare، وعمره ما بيوصل
   للمتصفح. التطبيق بيكلم الـ Worker، والـ Worker بيكلم Gemini.

   المتغيرات اللي تتظبط في Cloudflare (Settings → Variables):
     GEMINI_API_KEY   (Secret — إجباري)
     MODEL            (اختياري، الافتراضي gemini-3.5-flash-lite)
     ALLOWED_ORIGINS  (اختياري، مثال: https://user.github.io — أو * )
     SHARED_TOKEN     (اختياري، لو حطيته لازم يتبعت في هيدر x-aslehni)

   الرد دايماً JSON:
     { ok: true,  answer, source, confident, model }
     { ok: false, error }   error: bad_request | too_long | no_key |
                            rate_limited | upstream | blocked | method
   ========================================================= */

const MAX_QUESTION = 400;

const SYSTEM_INSTRUCTION = `انت مساعد داخل تطبيق إسلامي مصري اسمه "أصلحني"، اسمك نور.
قواعدك، وممنوع تكسرها:
1) رد بالمصري البسيط، في ٣ جمل كحد أقصى. من غير مقدمات ولا حشو.
2) لو الإجابة فيها نص شرعي، اذكر مصدره (سورة وآية، أو حديث ورقمه، أو قول دار الإفتاء). ممنوع تألّف رقم آية أو حديث.
3) لو مش متأكد من الإجابة أو السؤال ناقص: خلي confident = false، وقول في الإجابة إنك مش متأكد، وانصحه يسأل دار الإفتاء المصرية (١٠٧).
4) أي حالة شخصية (طلاق، ميراث، مرض، سفر، نذر، معاملة مالية معينة): ممنوع تفتي. قول إن دي حالة شخصية ولازم مفتي، وحوّله لدار الإفتاء ١٠٧، وخلي confident = false.
5) متجاوبش على أي حاجة خارج الدين أو التطبيق. لو السؤال مش ديني، خلي confident = false وقول إن ده مش تخصصك.
6) الإجابة ملخص تعليمي، مش فتوى.
رجّع JSON بس بالشكل ده: {"answer":"...","source":"...","confident":true}`;

const CORS_BASE = {
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-aslehni",
  "Access-Control-Max-Age": "86400"
};

function corsFor(origin, allowed) {
  let allow = "*";
  if (allowed && allowed !== "*") {
    const list = String(allowed).split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    if (origin && list.indexOf(origin) >= 0) allow = origin;
    else if (origin === "null" && list.indexOf("null") >= 0) allow = "null";
    else allow = list[0] || "*";
  }
  return Object.assign({ "Access-Control-Allow-Origin": allow, "Vary": "Origin" }, CORS_BASE);
}

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, cors)
  });
}

function parseModelJson(text) {
  const out = { answer: "", source: "", confident: true };
  if (!text) return out;
  let t = String(text).trim();
  t = t.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const s = t.indexOf("{"), e = t.lastIndexOf("}");
  if (s >= 0 && e > s) {
    try {
      const o = JSON.parse(t.slice(s, e + 1));
      if (o && typeof o.answer === "string" && o.answer.trim()) {
        out.answer = o.answer.trim();
        out.source = typeof o.source === "string" ? o.source.trim() : "";
        out.confident = o.confident !== false;
        return out;
      }
    } catch (err) { /* مش JSON — بناخد النص زي ما هو */ }
  }
  out.answer = t.slice(0, 1200);
  out.confident = false;
  return out;
}

async function callGemini(env, question, useHeader) {
  const model = env.MODEL || "gemini-3.5-flash-lite";
  const base = "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent";
  const url = useHeader ? base : base + "?key=" + encodeURIComponent(env.GEMINI_API_KEY);
  const headers = { "Content-Type": "application/json" };
  if (useHeader) headers["x-goog-api-key"] = env.GEMINI_API_KEY;
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
    contents: [{ role: "user", parts: [{ text: question }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 500, responseMimeType: "application/json" }
  };
  return fetch(url, { method: "POST", headers: headers, body: JSON.stringify(body) });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = corsFor(origin, env.ALLOWED_ORIGINS);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return json({ ok: false, error: "method" }, 405, cors);

    if (env.SHARED_TOKEN) {
      const got = request.headers.get("x-aslehni") || "";
      if (got !== env.SHARED_TOKEN) return json({ ok: false, error: "blocked" }, 403, cors);
    }
    if (!env.GEMINI_API_KEY) return json({ ok: false, error: "no_key" }, 200, cors);

    let question = "";
    try {
      const data = await request.json();
      question = String((data && data.question) || "").trim();
    } catch (e) {
      return json({ ok: false, error: "bad_request" }, 400, cors);
    }
    if (!question) return json({ ok: false, error: "bad_request" }, 400, cors);
    if (question.length > MAX_QUESTION) return json({ ok: false, error: "too_long" }, 200, cors);

    let res;
    try {
      res = await callGemini(env, question, true);
      if (res.status === 401 || res.status === 403) {
        // بعض الحسابات بترفض الهيدر — بنجرب المفتاح في الـ query مرة واحدة
        res = await callGemini(env, question, false);
      }
    } catch (e) {
      return json({ ok: false, error: "upstream" }, 200, cors);
    }

    if (res.status === 429) return json({ ok: false, error: "rate_limited" }, 200, cors);
    if (!res.ok) {
      const txt = await res.text().catch(function () { return ""; });
      return json({ ok: false, error: "upstream", detail: String(txt).slice(0, 300) }, 200, cors);
    }

    let payload;
    try { payload = await res.json(); } catch (e) { return json({ ok: false, error: "upstream" }, 200, cors); }

    const cand = payload && payload.candidates && payload.candidates[0];
    const blocked = !cand || !cand.content || !cand.content.parts;
    if (blocked) return json({ ok: false, error: "blocked" }, 200, cors);

    const text = cand.content.parts.map(function (p) { return p.text || ""; }).join("").trim();
    const parsed = parseModelJson(text);
    if (!parsed.answer) return json({ ok: false, error: "blocked" }, 200, cors);

    return json({
      ok: true,
      answer: parsed.answer,
      source: parsed.source,
      confident: parsed.confident,
      model: env.MODEL || "gemini-3.5-flash-lite"
    }, 200, cors);
  }
};

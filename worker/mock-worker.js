/* سيرفر وهمي بيقلّد رد الـ Worker — للاختبار بس (node worker/mock-worker.js) */
const http = require("http");
const PORT = process.env.PORT || 8788;

http.createServer((req, res) => {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-aslehni"
  };
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  let body = "";
  req.on("data", c => body += c);
  req.on("end", () => {
    let q = "";
    try { q = (JSON.parse(body || "{}").question || ""); } catch (e) {}
    const send = (code, obj) => { res.writeHead(code, Object.assign({ "Content-Type": "application/json; charset=utf-8" }, cors)); res.end(JSON.stringify(obj)); };
    if (/429|زحمة/.test(q)) return send(200, { ok: false, error: "rate_limited" });
    if (!q) return send(400, { ok: false, error: "bad_request" });
    if (q.length > 400) return send(200, { ok: false, error: "too_long" });
    if (/مش عارف|مفيش/.test(q)) return send(200, { ok: false, error: "blocked" });
    send(200, {
      ok: true,
      answer: "ده رد تجريبي من الموديل على سؤالك: «" + q + "». في النسخة الحقيقية هنا بيجي جواب Gemini.",
      source: "مصدر تجريبي — دار الإفتاء المصرية",
      confident: true,
      model: "gemini-3.5-flash-lite (mock)"
    });
  });
}).listen(PORT, () => console.log("mock worker on " + PORT));

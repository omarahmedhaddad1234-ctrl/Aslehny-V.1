#!/usr/bin/env node
/* =========================================================
   توليد مفاتيح VAPID من الترمنال (بديل worker/vapid-keygen.html)
   التشغيل:  node worker/vapid-keygen.mjs
   بيطبع JSON فيه المفتاح العام (للتطبيق) والخاص (للـ Worker).
   ========================================================= */
import crypto from "node:crypto";

const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const pubJwk = pair.publicKey.export({ format: "jwk" });
const privJwk = pair.privateKey.export({ format: "jwk" });

const pubRaw = Buffer.concat([
  Buffer.from([0x04]),
  Buffer.from(pubJwk.x, "base64url"),
  Buffer.from(pubJwk.y, "base64url")
]);

const publicKey = pubRaw.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const privateJwk = JSON.stringify({ kty: "EC", crv: "P-256", x: pubJwk.x, y: pubJwk.y, d: privJwk.d });

console.log("\n=== المفتاح العام (js/config.js → push.vapidPublicKey) ===");
console.log(publicKey);
console.log("\n=== المفتاح الخاص (Cloudflare Secret → VAPID_PRIVATE_JWK) ===");
console.log(privateJwk);
console.log("\nمتحطش المفتاح الخاص في التطبيق ولا في GitHub.\n");

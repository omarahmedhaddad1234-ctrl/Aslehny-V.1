> **ملاحظة (ديسمبر ٢٠٢٦):** الطريقة دي اتلغت. الإشعارات بقت من Cloudflare Worker مجاني
> من غير خطة Blaze ولا بطاقة — شوف `worker/README-push-ar.md`. الفولدر ده اتساب للتاريخ بس.

# سيرفر اختياري (متجربش على مشروع حقيقي)

الكود ده **مكتوب ومتراجعش عليه في مشروع فايربيز شغال**. جرّبه على مشروع تجريبي الأول.

## ١) إشعارات Push حقيقية والتطبيق مقفول

`index.js` فيه `prayerPush` — بيشتغل كل ٥ دقايق بـ Cloud Scheduler، بيقرأ إحداثيات كل مستخدم من `users/{uid}`، بيحسب المواقيت بـ `adhan`، وبيبعت FCM:

- عند أذان كل صلاة
- تذكير كل ١٥ دقيقة بعدها لحد ما اليوم يتسجل إنه اتصلّى (٤ تذكيرات كحد أقصى)

### الخطوات
```bash
npm i -g firebase-tools
firebase login
cd optional/functions
firebase use --add            # اختار مشروعك
npm install
firebase deploy --only functions
```
- لازم المشروع على خطة **Blaze**. Cloud Scheduler بيكلف **$0.10 لكل job في الشهر**، وكل حساب فاتورة عنده **٣ jobs مجاناً**.
- التطبيق بيحفظ `fcmTokens` و`lat/lon` في `users/{uid}` لما تفعّل الإشعارات وتستخدم GPS.

## ٢) مساعد الأسئلة بموديل

`aiProxy` — HTTP function بتاخد `{question}` وبترد `{answer, sources}`.
```bash
firebase functions:secrets:set GEMINI_API_KEY
```
وحط رابط الـ function في `aiProxyUrl` في `js/config.js`.

> المفتاح بيفضل على السيرفر. **عمره ما يتحط في كود الواجهة.**

# অচেনা আড্ডা — Setup Guide (ফোন থেকেই হবে)

সাইটটা Cloudflare Workers + Durable Objects-এ চলবে — ফ্রি, ঘুমায় না।
Durable Object থাকায় শুধু code paste করে হবে না; GitHub থেকে deploy করতে হবে।
সব ধাপ ফোনের Chrome দিয়েই করা যাবে।

## ধাপ ১ — GitHub-এ repo বানাও
1. github.com-এ login করো (imranbroh57)
2. **+** → **New repository** → নাম দাও `ochena-adda` → **Public** → Create
3. Repo-তে **Add file → Upload files** দিয়ে এই ২টা file upload করো:
   - `worker.js`
   - `wrangler.toml`
4. **Commit changes** চাপো

## ধাপ ২ — Cloudflare-এ connect করো
1. dash.cloudflare.com → login (bot-এর জন্য বানানো account-টাই)
2. বামে **Workers & Pages** → **Create** → **Import a repository** (Workers Builds)
3. GitHub connect করে `ochena-adda` repo select করো
4. Deploy command: `npx wrangler deploy` (default-ই থাকে) → **Save and Deploy**
5. ১–২ মিনিট পর সাইট live হবে: `https://ochena-adda.<তোমার-subdomain>.workers.dev`

## ধাপ ৩ — Admin key বসাও (report দেখার জন্য)
1. Workers & Pages → `ochena-adda` → **Settings** → **Variables and Secrets**
2. **Add** → Type: **Secret**, Name: `ADMIN_KEY`, Value: নিজের পছন্দের গোপন শব্দ/সংখ্যা
3. Save করো

তারপর browser-এ খুললেই report দেখতে পারবে:
- Report list: `https://ochena-adda.<subdomain>.workers.dev/admin/reports?key=তোমার-key`
- Feedback list: `.../admin/feedback?key=তোমার-key`
- কাউকে ban করতে: `.../admin/ban?key=তোমার-key&cid=<report-এ-থাকা-reported-id>`

⚠️ ADMIN_KEY কাউকে দিও না, chat-এও পাঠিও না।

## ধাপ ৪ — Test করো
1. নিজের ফোনে সাইট খুলে Start chatting করো
2. আরেকটা browser (বা বন্ধুর ফোন) থেকে একই সাইট খুলে Start করো
3. দুজন জুড়ে গেলে message পাঠিয়ে দেখো, Next / Report / Block test করো

মনে রেখো: user না থাকলে "Looking for a stranger…" দেখাবে — এটাই স্বাভাবিক।
Online counter-এ আসল সংখ্যাই দেখায়।

## পরে update করতে চাইলে
GitHub repo-তে `worker.js` বদলে commit করলেই Cloudflare নিজে নিজে নতুন version deploy করে দেবে।

## ফ্রি plan-এর সীমা
Cloudflare free plan-এ Durable Objects চলবে ছোট-মাঝারি user পর্যন্ত।
User অনেক বেড়ে গেলে (হাজার হাজার একসাথে) তখন paid plan ($5/মাস) লাগতে পারে।

## v1.1 Update — Captcha (Turnstile) চালু করা
1. Cloudflare dashboard → **Turnstile** → **Add widget**
2. Widget name: `ochena-adda`, Domain: `ochena-adda.imranbroh57.workers.dev`
3. Widget mode: **Managed** → Create
4. দুটো key পাবে: **Site Key** আর **Secret Key**
5. Workers & Pages → `ochena-adda` → **Settings** → **Variables and Secrets**:
   - `TURNSTILE_SITE_KEY` = Site Key (সাধারণ variable)
   - `TURNSTILE_SECRET` = Secret Key (**Secret** type)
   - `ADMIN_KEY` = নিজের গোপন শব্দ (**Secret** type) — report দেখার জন্য
6. Save করলেই captcha চালু হয়ে যাবে। Key না বসালে captcha ছাড়াই সাইট চলবে।

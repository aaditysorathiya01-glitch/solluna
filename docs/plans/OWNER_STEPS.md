# Aaditya ke steps, ek step mein ek kaam (1 Jan 2027)

Keys aur passwords **sirf Render mein** daalein, chat mein kabhi nahi. Button ke naam thode alag ho sakte hain.

## A. Encryption key (2 minute, sabse pehle)
1. dashboard.render.com kholein → **solluna-preview** → **Environment**.
2. `DATA_ENCRYPTION_KEY` ke saamne aankh wala button dabayein aur value copy karein.
3. Apne password manager mein "Solluna DATA_ENCRYPTION_KEY" naam se save karein. Iske bina koi backup nahi khulegi.

## B. Supabase (doosri copy)
4. supabase.com pe free account banayein.
5. **New project** banayein: region **Singapore**, database password mein sirf letters aur numbers.
6. Upar **Connect** dabayein → **Session pooler** chunein (port 5432) → address copy karein.
7. Address mein `[YOUR-PASSWORD]` ki jagah step 5 wala password likhein.
8. Render → Environment → Add: naam `SUPABASE_DATABASE_URL`, value wahi address → **Save only**.

## C. Aiven (teesri copy)
9. aiven.io pe free account banayein.
10. **Create service** → **PostgreSQL** → plan **Free**.
11. Service "Running" dikhe to **Service URI** copy karein.
12. Render → Environment → Add: `AIVEN_DATABASE_URL` → **Save only**.

## D. Cloudflare R2 (roz ki backup)
13. dash.cloudflare.com → **R2** kholein. Card maange to daalna hai ya nahi, ye aap tay karein.
14. **Create bucket**: naam `solluna-backup`, public access band rehne dein.
15. R2 ke **Manage API tokens** → **Create token** → permission **Object Read & Write**, sirf `solluna-backup` ke liye.
16. Render mein ye chaar naam, ek-ek karke, **Save only**:
    - `R2_ACCOUNT_ID`: R2 page pe likha Account ID
    - `R2_ACCESS_KEY_ID`: token ka Access Key ID
    - `R2_SECRET_ACCESS_KEY`: token ka Secret Access Key
    - `R2_BUCKET`: `solluna-backup`
17. Mujhe likhein: **"values daal di"**. Main khaali waqt mein server dobara chalakar copy check karunga.

## E. Domain solluna.co.in (1 Jan, 1:30 PM se kar sakte hain)
18. dash.cloudflare.com → **solluna.co.in** → **DNS** → **Records**.
19. Poore page ka screenshot rakhein.
20. Naam `@` ya `solluna.co.in` wale **A** aur **AAAA** records hi delete karein (GitHub ke: 185.199.108.153 se 185.199.111.153, aur 2606:50c0 se shuru hone wale).
21. Naya record: Type **CNAME**, Name `@`, Target `solluna-preview.onrender.com`, Proxy **DNS only** → Save.
22. `www` ka purana record badlein: Type **CNAME**, Target `solluna-preview.onrender.com`, Proxy **DNS only** → Save.
23. **MX, TXT aur `app` wale records ko haath na lagayein.** Emails aur Flipkart OTP unhi se aate hain.
24. Mujhe likhein: **"DNS badal diya"**. Main certificate aur site check karunga.
25. Jab main bolun: github.com → repo **solluna** → **Settings** → **Pages** → teen dot → **Unpublish site**. Isse games ki website offline hogi. Repo ya branch delete na karein; games ka saara data wahin hai.

**18-24 ho gaye (1 Jan, DNS aur certificate jaanche).**

## E2. Google mein nayi site (apne Google login se)
1. search.google.com/search-console kholein. solluna.co.in pehle se dikhe to step 7 par jaayein.
2. **Add property** → **Domain** → `solluna.co.in` likhein → **Continue**.
3. Google jo TXT value dikhaye (`google-site-verification=...`) use copy karein.
4. Cloudflare → solluna.co.in → DNS → **Add record**: Type **TXT**, Name `@`, Content wahi value → Save.
5. Ye **naya** record hai. Purane TXT aur MX ko haath na lagayein. Verify hone ke baad bhi ise delete na karein.
6. Search Console mein **Verify** dabayein. Na ho to 10 minute baad phir.
7. Left mein **Sitemaps** → `https://solluna.co.in/sitemap.xml` → **Submit**.
8. Upar search box mein `https://solluna.co.in/` → Enter → **Request indexing**.
9. Wahi `https://solluna.co.in/services` ke liye.
10. **Removals** tool use na karein: games wali site ka address wahi hai, nayi site bhi Google se hat jayegi.

## F. Baaki
26. Neon → **Billing** → agle billing period ki tareekh mujhe likhein.
27. razorpay.com pe account banayein, business type **Proprietorship**.
28. KYC documents daalein, website `https://solluna.co.in` likhein. Terms aap khud padhkar accept karein.
29. **Test Mode** → **API Keys** → Generate → Render mein `RAZORPAY_KEY_ID` aur `RAZORPAY_KEY_SECRET`.
30. **Webhooks** → Add: address `https://solluna.co.in/api/billing/webhook/razorpay`; events `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`. Secret khud banayein, wahi Render mein `RAZORPAY_WEBHOOK_SECRET`.
31. KYC pass hone pe live keys daalein aur Live Mode mein webhook dobara banayein.

## G. Chhote sawaal (kuch nahi rukta)
- Client offer approve kare to bot Flipkart pe join kare?
- Competitor monitoring: bot public product pages padhe?
- Payment check: 30 din baad "check karo" theek hai?
- Return na mile: Seller Hub ke SPF page pe 60 aur 120 din hi likhe hain?
- Render ka paid server, lagbhag Rs 620 mahina, pehle paid client se pehle?
- Naye clients 7 January se, agar 3 din sab sahi chale?

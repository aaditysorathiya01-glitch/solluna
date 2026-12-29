# Aaditya ke steps, isi order mein (29 Dec 2026)

Baaki sab Claude karega. Keys aur passwords **sirf Render mein**, chat mein kabhi nahi. Button ke naam thode alag ho sakte hain.
Render: solluna-preview → Environment → Add variable → **Save only** (deploy nahi).

## A. Pehle ye (lagbhag 1 ghanta)
**1. Razorpay** (sabse pehle, kyunki KYC mein din lagte hain)
- razorpay.com pe account, business type Proprietorship, KYC documents. Terms aap khud padhkar accept karein.
- Website: `https://solluna.co.in`. Wahan abhi games ki website hai, isliye live keys domain badalne ke baad hi mil sakti hain.
- Test Mode → API Keys → Generate. Render mein `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`.
- Webhooks → Add: address `https://app.solluna.co.in/api/billing/webhook/razorpay`; events `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`. Secret khud banayein aur wahi Render mein `RAZORPAY_WEBHOOK_SECRET`.

**2. Neon:** Billing page pe agle billing period ki tareekh dekhkar mujhe batayein.

**3. Supabase:** naya project, region Singapore. Connect → **Session pooler** (port 5432) ka address, password ke saath → `SUPABASE_DATABASE_URL`.

**4. Aiven:** free PostgreSQL service → Service URI → `AIVEN_DATABASE_URL`.

**5. Cloudflare R2:** ek private bucket; Manage API tokens → Object Read & Write, sirf usi bucket ke liye. Render mein `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`. Card maange to add karna aapka faisla hai.

**6. Encryption key:** Render se `DATA_ENCRYPTION_KEY` copy karke password manager mein. Iske bina backup nahi khulti.

**7. Domain ki tayyari:** solluna.co.in ka DNS jahan hai (Cloudflare ya registrar) wahan login check karein aur maujooda records ka screenshot rakhein. Abhi kuch badalna nahi hai.

## B. Chhah haan
1. Neon khulte hi 1 January ko naya version live karna.
2. Test switches, demo logins aur automation login band karna.
3. Neon na khule to Launch plan, lagbhag ₹60 din.
4. Render ka paid server, lagbhag ₹620 mahina, pehle paid client se pehle.
5. Naye clients 7 January se, agar 3 din sab sahi chale.
6. Domain: solluna.co.in pe platform, games ki website `games.solluna.co.in` pe.

## C. 1 January ke baad
0. **Domain (1 PM ke stock check ke baad, jab main bolun):** DNS mein `games` ka naya record, phir `@` aur `www` ko Render pe. Exact values main us waqt dunga. **MX aur TXT records ko haath nahi lagana.**
1. 2-3 items ki asli ginti Stock tab se milana (1 PM ke baad).
2. KYC pass hote hi Render mein test keys ki jagah live keys, aur Live Mode mein webhook dobara banana.
3. Ek chhoti asli payment: 99% wala promo code, Reseller plan, lagbhag ₹24. Invoice dekhna. Refund aap Razorpay se karein.
4. Admin → Launch check mein sab "Done" dekhna, phir naye clients.

## D. Baaki sawaal (launch nahi rukta)
1. Client offer approve kare to bot Flipkart pe join kare?
2. Competitor monitoring: bot public product pages padhe?
3. Payment check: 30 din baad "check karo" theek hai?
4. Return na mile: Seller Hub ke SPF page pe 60 aur 120 din hi likhe hain?
5. Offers / price page aur payment-ads ticket ke links.
6. Code repository private karna. Pehle dekhna hoga ki solluna.co.in ki website band na ho.

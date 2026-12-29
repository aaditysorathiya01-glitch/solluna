# SOLLUNA go-live plan: 1 January 2027 (Flipkart only)

**Result: 1 January ko Solluna purane clients ke liye chalu ho sakta hai, agar us din Neon khul jaye; subah app.solluna.co.in pe, dopahar baad final address solluna.co.in pe. Naye clients se paisa Razorpay jude bina nahi aa sakta. Isliye do kadam: 1 Jan ko chalu, 7 Jan se naye clients.**

**Aaditya ke steps, ek-ek karke: `docs/plans/OWNER_STEPS.md`.** Kya bacha hai, ye Admin → Launch check khud batata hai.

Bana: 27 Dec 2026. Sirf plan hai: live karna, paisa aur client ko message Aaditya ki haan ke baad. Amazon hold pe. COD / GetSolluna alag project hai, is plan mein nahi.

## 1. Aaditya ke steps
| Kab tak | Kya | Na ho to |
|---|---|---|
| 28 Dec | **Razorpay:** account aur KYC shuru. Test keys turant, live keys KYC ke baad (Razorpay ke hisaab se 24-48 ghante, kuch sources 3-4 din). Wo website bhi dekhta hai, isliye live keys site chalu hone ke baad aa sakti hain | Online payment band, naya client paisa nahi de sakta |
| 28 Dec | **Neon → Billing** page pe agle billing period ki tareekh dekhna | 1 Jan sirf andaza hai |
| 31 Dec, 11 AM | Supabase, Aiven, Cloudflare R2 ke free accounts, values Render mein | Site chalegi, par data ki doosri copy aur backup nahi |
| 31 Dec, 11 AM | `DATA_ENCRYPTION_KEY` password manager mein | Backup nahi khul sakti |
| 1 Jan se pehle | Neeche section 2 ke 4 jawab | Deploy ruka rahega |
| Jab time mile | Offers / price page aur payment-ads ticket ke links | Sirf wo do bots baad mein; launch nahi rukta |

## 2. Chaar jawab chahiye
1. **1 Jan ko deploy:** Neon khulte hi naya version live karna. Salah: haan.
2. **Neon us din na khule to:** Launch plan pe kuch din. Salah: haan, lagbhag ₹60 din, jab chaho wapas free.
3. **Render ka paid server (Starter, lagbhag ₹620 mahina):** Salah: haan, pehla paid client aane se pehle. Free server mein processor bahut kam hai.
4. **Naye clients 7 Jan se:** Salah: haan, jab section 5 ke checks lagataar 3 din pass hon.

## 3. Order
| Din | Kaam | Kaun |
|---|---|---|
| 28-30 Dec | Launch switches taiyaar (section 4), sab tests, doosri chat ka code milana. 30 Dec raat se naya feature band, sirf bug fix | Claude |
| 31 Dec 11:10 AM | Accounts jude ya nahi, aakhri tests | Claude |
| 1 Jan 5:40 AM | Neon check → chal raha bot khatam → deploy → data ki copy, har table milakar | Claude |
| 1 Jan 11 AM | Daily labels | Bot, Claude dekhega |
| 1 Jan 1 PM / 4 PM / 9 PM | Stock, band dinon ke orders ka catch-up, returns. 2-3 items ki asli ginti milana | Bot; ginti client ya Aaditya |
| 2 Jan | Pehli raat ki backup check. Razorpay test payment, phir ₹1 jaisa chhota asli payment aur refund | Claude, Aaditya |
| 2-4 Jan | Jo cheezein asli Flipkart pe kabhi nahi chali, ek-ek karke (section 6) | Saath mein |
| 5 Jan | CA files, aur 10 PM ko December ka temporary P&L | Bot |
| 7 Jan | Naye clients ke liye kholna | Aaditya ki haan |

## 4. Launch se pehle test wale switch band
- Test banner, test mode aur demo plans band; demo accounts band ya delete (delete sirf Aaditya ki haan se).
- Email na jaye to password reset link screen pe dikhane wala test setting band. **Code mein 29 Dec ko band kiya: email fail ho tab bhi link nahi dikhta. Setting `EXPOSE_AUTH_LINKS` bhi 1 Jan ko hatani hai.**
- Automation ka staff login band, ya Aaditya ki haan se rakha jaye.
- Razorpay webhook aur GST invoice ek asli payment pe check.
- `verify-production.mjs` (read-only) app.solluna.co.in pe.
- Address: **solluna.co.in** (Aaditya, 29 Dec). Section 11 dekhein.

## 5. 7 Jan ko kholne ki shart
Lagataar 3 din: (1) site bina ruke, (2) daily labels poore, (3) stock aur returns check pass, (4) raat ki backup khuli aur gini gayi, (5) ek asli payment + invoice sahi. Ek bhi fail ho to tareekh aage.

## 6. Kya bacha hai
- **Bana hai, asli Flipkart pe baaki:** stock wapas bharna, band dinon ka stock catch-up, client ka jawab ticket pe, rating / offers check, chat se stock 0, database copy aur shift.
- **Nahi bana, launch ke baad:** offers aur price badalna, ads launch karna, payment / ads tickets sahi page se, competitor monitoring (Growth plan mein vaada hai), naya seller account kholne ka bot.
- Jab tak ye na bane, wo kaam team haath se karegi, ya client ko pehle bata dena hoga.

## 7. Kharcha (lagbhag, $1 = ₹88)
| Cheez | Mahina |
|---|---|
| Neon, Supabase, Aiven, R2 | ₹0 (Neon Launch lena pade to lagbhag ₹60 din) |
| Render Starter | ₹620 (zyada clients pe Standard ₹2,200) |
| Steel bot browser | $0.10 ghanta: Growth client lagbhag ₹90, Premium ₹150. Pehle free credit kaatega; credit 90 din chalta hai |
| Claude (manager) | Istemaal ke hisaab se; asli figure Admin → Manager cost, database khulne pe |
| Razorpay | Aam taur pe 2% + GST har payment pe |

**Zaroori kharcha: ₹0. Salah wala: lagbhag ₹620 mahina + per client ₹90-150.** Prices web guides se hain; Steel ka daam uske docs se.

## 8. Risk
1. **Neon 1 Jan ko na khule.** Bachav: Launch plan ke kuch din.
2. **Purana database 25 Dec se band hai, aaj koi backup nahi.** Khulte hi pehla kaam copy. Neon pe kuch delete nahi hoga.
3. **7 din ka ruka kaam ek saath:** galat ginti ho sakti hai, isliye asli ginti milana zaroori.
4. **Flipkart bot ke istemaal pe rok laga sakta hai.** Client Terms section 6 mein ye risk maanta hai; official API hi pakka hal hai.
5. **Free server aur free databases ki guarantee nahi.**
6. **Code repository public hai.** Private karne se pehle: free GitHub plan pe solluna.co.in ki website band ho sakti hai.

## 9. Rehearsal, 29 Dec (sirf local, nakli data)
- Naya version abhi live wale version ke database pe chala; Supabase aur Aiven ki jagah do local databases mein poori copy 1 minute mein bani, ginti barabar.
- Test switches band, HTTPS, nakli Razorpay: `verify-production.mjs` 26 mein se 26 pass.
- 20 log ek saath, 30 second: koi error nahi. Memory 464 MB se 390-405 MB (limit 512). Render Starter mein bhi 512 MB hi hai, wo processor aur bharosa badhata hai; memory kam pade to Standard chahiye.
- Payment ki do kamiyan band: (a) authorised payment ab khud capture hoti hai, warna paisa client ko wapas chala jata; (b) pehli koshish fail hone ke baad usi order pe doosri koshish ab plan chalu karti hai.

## 10. 1 Jan ko Claude ke server steps (haan ke baad)
1. Deploy se **pehle** hatana: `PREVIEW_MODE`, `PREVIEW_BANNER`, `PREVIEW_DEMO_SUBSCRIPTIONS`, `EXPOSE_AUTH_LINKS`, aur `BOT_ADMIN_*`. Banner build ke time page mein lagta hai, isliye deploy ke baad hatane se nahi jaata.
2. `APP_URL` = https://app.solluna.co.in dekhna.
3. Deploy, phir log mein `[db] using NEON` aur dono `full copy done`.
4. `node platform/deploy/verify-production.mjs https://app.solluna.co.in` (bina `--write`).
5. Demo logins aur automation login band karna (delete nahi).
6. Admin → Launch check padhna, phir 11 AM labels aur 1 PM stock.

## 11. Domain: solluna.co.in (Aaditya ka faisla, 29 Dec)
**Domain pehle se hamara hai, kharidna nahi hai.** Abhi us pe games ki website hai (GitHub Pages); platform app.solluna.co.in pe hai. Badlaav sirf Aaditya ki haan ke baad.

| Kab | Kya | Kaun |
|---|---|---|
| 1 Jan subah | Platform pehle app.solluna.co.in pe khulega (DNS mein kuch nahi badalta) | Claude |
| 1 Jan, 1 PM ka stock check pass hone ke baad | Render mein `solluna.co.in` jodna (www saath mein) | Claude, haan ke baad |
| Usi waqt | Games ki website ko `games.solluna.co.in` pe le jaana: naya DNS record aur GitHub Pages ka custom domain | Aaditya (DNS), Claude (GitHub, haan ke baad) |
| Phir | DNS mein `@` aur `www` ko Render pe bhejna | Aaditya |
| Certificate bante hi | `APP_URL` badalna, naya build, phir sign-in, emails ke links, `verify-production.mjs https://solluna.co.in` | Claude |

- **DNS mein sirf `@` aur `www` ke website records badlenge.** Purane A / AAAA / CNAME ka screenshot pehle. **MX aur TXT ko haath nahi:** unhi se ops@ ke OTP aur hamari emails chalti hain.
- Cloudflare DNS ho to `@` aur `www` dono CNAME → `solluna-preview.onrender.com`, "DNS only". Doosri company ho to `@` ALIAS, ya A record jo Render us waqt dikhaye.
- app.solluna.co.in chalta rahega aur pages solluna.co.in pe bhej dega; mailbox aur Razorpay ka `/api` address dono pe chalta hai.
- Certificate banne tak solluna.co.in thodi der band dikh sakta hai. Client tab bhi app.solluna.co.in se kaam kar sakte hain, isliye redirect wala build certificate ke **baad** hoga.
- **Wapsi:** `@` aur `www` ke purane records wapas, `APP_URL` wapas app.solluna.co.in, dobara build.
- Dhyan: games ke packing / QR code pe solluna.co.in chhapa ho to log platform pe pahunchenge.

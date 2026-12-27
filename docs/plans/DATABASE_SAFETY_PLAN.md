# Free database + automatic shifting: plan (27 Dec 2026)

**Status: Aaditya ki haan 27 Dec 2026, in badlaavon ke saath: Neon pehla, Supabase doosra; koi alert nahi, 85% pe apne aap shift; server database ko kam jagaye. Code bana aur 3 local databases pe test hua. Live nahi hai. **Faisla 27 Dec: Neon Launch nahi lena, 1 January ke free reset tak rukna.** Us din pehla kaam: Neon khulte hi naya version deploy, data ki poori copy Supabase aur Aiven pe, phir backup.

**Section 3 se 7 mein jahan bhi purani soch likhi hai, ye version sahi hai:**
- **Main: Neon. Doosra: Supabase. Teesri copy: Aiven. Files aur backup: Cloudflare R2.** Naya mahina shuru hone pe main raat ko apne aap Neon pe wapas aata hai.
- **Alert nahi.** Halat Admin → Database page pe dikhti hai.
- **Neon ko sone dena:** jab koi site use nahi kar raha aur bot nahi chal raha, to timers database ko nahi poochte. Sab ek saath har 30 minute mein (:00 aur :30), aur kisi kaam ke tay samay pe. Khaali din ka hisaab: 5 ghante se kam; free mein roz ke lagbhag 13 ghante milte hain. `apps/api/src/common/pace.ts`
- **Copy:** har badlaav ke baad 1 minute ke andar Supabase aur Aiven pe. Neon jab copy ho, to raat ko ek baar.
- **Backup:** roz 3 AM, copy se banti hai, encrypt hokar R2 pe jati hai aur usi raat khol kar gini jati hai. 14 din + 8 hafte.
- **Files:** database mein hi rehti hain (yaani teeno databases mein). Size sabse chhoti limit ke aadhe se upar jaye tabhi 7 din se purani files R2 pe jati hain, wapas padh kar milaane ke baad.
- **Purana main achanak shift ke baad wapas aaye:** jo rows copy tak nahi pahunchi thi wo `_rescued` mein aur poora database R2 backup `old-...` mein pehle save hota hai. R2 na ho to use haath nahi lagta.

**Code:** `platform/apps/api/src/chain/`. **Test:** `npm run test:db -w @solluna/api` (3 Postgres servers chahiye, script khud banata hai). **Backup wapas laana:** `restore.ts` ke upar likha hai.

**Settings (Render, chat mein kabhi nahi):** `NEON_DATABASE_URL` (pehle se hai), `SUPABASE_DATABASE_URL` (Session pooler, port 5432), `AIVEN_DATABASE_URL`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`. Neon paid plan pe ho to `NEON_LIMIT_HOURS=0`, `NEON_LIMIT_TRANSFER_GB=0`. Neon mein compute ka max size 0.25 rakhna zaroori hai, ghanton ki ginti usi pe hai.

## 1. Nateeja
- **Ho sakta hai**, par "ek khatam, phir doosra" wali chain se nahi. Limit khatam hone ke baad database se data nahi nikalta, isliye doosri copy **pehle se taiyaar** honi chahiye.
- **Sahi tareeka:** ek main database, ek hamesha taiyaar copy, ek roz ki backup file, aur unke upar automatic shifting.
- **Aaj ka data pehle Neon se nikalna hoga.** Uske liye Neon khulna zaroori hai: Launch plan, ya agla billing period (andaza 1 January). Tab tak system ban aur test ho sakta hai, live nahi ho sakta.

## 2. Neon ab tak free kaise chala
- Free plan: har project ko mahine mein 100 compute hours, 1 GB storage, 5 GB transfer. Database 5 minute khaali rahe to so jata hai aur ghante nahi ginte.
- Hamara server har 2-3 second mein database se kaam poochta hai, isliye wo kabhi soya nahi. Sabse chhote size pe 24 ghante = 6 compute hours, yaani **lagbhag 17 din**.
- 8 Dec ko shuru, 25 Dec raat ko band: hisaab baithta hai. Pakki wajah Neon ke Usage page pe hi dikhegi (transfer limit bhi ho sakti hai).
- Limit ke baad project agle billing period ya upgrade tak band rehta hai. Neon apne aap paisa nahi kaatta.

## 3. Free providers
| Provider | Free limit | Hamare use pe | Kaam |
|---|---|---|---|
| **Supabase** | 500 MB database, 5 GB transfer/mahina, 2 active projects. Ghanton ki limit nahi. 7 din kam use pe pause | Size aur transfer control mein rahe to mahine ka ant nahi | **Main** |
| **Aiven** | 1 GB, 1 GB RAM, 20 connections, 1 free Postgres per organization. Region nahi chun sakte, SLA nahi, khaali pada rahe to band (pehle notice) | Lagataar chal sakta hai | **Taiyaar copy** |
| **Neon** | 100 compute hours, 1 GB, 5 GB transfer per project | Roz kuch minute jaage to limit ka chhota hissa; emergency mein lagbhag 17 din | **Reserve** |
| **Cloudflare R2** (files, database nahi) | 10 GB, download free | Files aur roz ki backup | **Files + backup** |
| CockroachDB Basic | 50M request units, 10 GB; card lagta hai, aur nayi signups ke liye sources alag baat kehte hain | Postgres jaisa hai, wahi nahi; code badalna padega | Nahi |
| Prisma Postgres | 2 lakh operations/mahina | Lagbhag 1 din | Nahi |
| Koyeb | Bahut kam ghante | Lagbhag 2 din | Nahi |
| Render free Postgres | 30 din, phir delete | 30 din | Nahi |
| Xata | Managed free plan ab nahi | - | Nahi |

Limits badalti rehti hain; account banate waqt dobara check karenge.

## 4. Rules kya kehte hain
- **Alag-alag company ka ek-ek free account:** padhe gaye rules mein iski manahi nahi mili.
- **Ek hi company mein naye accounts ghumana: hum nahi karenge.** Supabase ki policy (AUP 4.2) bina permission zyada accounts rakhna mana karti hai aur access band kar sakti hai. Account band = data bhi atka.
- Neon ek account mein kai projects deta hai, par wo alag apps ke liye hain. Limit se bachne ke liye projects ghumane pe Neon ke terms humein nahi mile, isliye plan us pe nirbhar nahi hai.
- **Neon aur Aiven ke terms page yahan se nahi khule.** Aiven free plan ko seekhne aur prototype ke liye batata hai. Dono ke terms live karne se pehle padhne honge.

## 5. System kaise chalega
```
App (Render) ──> MAIN: Supabase
                   │ har 1 minute, sirf badli hui rows
                   ▼
                 COPY: Aiven ──raat ko──> backup file, encrypted (Cloudflare R2)
                                              │ usi file se restore
                                              ▼
                                          RESERVE: Neon
Photos, labels, PDFs ──> Cloudflare R2
```
- **Files database se bahar:** abhi har photo, label aur PDF database ke andar hai; 500 MB sabse pehle isi se bharega.
- **Har 1 minute ki copy:** har table ka badlaav ek list mein likha jata hai (delete bhi) aur copy pe chala jata hai.
- **Raat ki backup Aiven se banegi,** Supabase se nahi, taaki Supabase ka 5 GB transfer bache.
- **Neon roz usi backup file se bharega.** Isse roz saabit hota hai ki backup sach mein khulti hai.
- **Database se poochna kam:** naya kaam aate hi bot ko andar se signal; khaali samay mein har 2-3 second ki jagah kam baar.

## 6. Shift kab aur kaise
| Halat | Kya hoga | Data |
|---|---|---|
| Kisi limit ka **70%** | Aapko private chat mein alert | - |
| Kisi limit ka **85%** | Raat 2-4 baje, jab koi bot na chal raha ho: likhna band, aakhri copy, har table ki ginti aur checksum milaan, phir shift. Site kuch minute band | **Zero loss** |
| Milaan mein ek bhi fark | Shift radd, purana main chalta rahega, alert | Zero loss |
| Main achanak **5 minute** band | Automatic shift copy pe, turant alert | Aakhri **1-2 minute** ka data chhoot sakta hai |
| Main aur copy dono band | Neon reserve | Aakhri raat ki backup tak |

- **Do main kabhi nahi:** har shift pe number badhta hai (1, 2, 3...). Sabse bada number hi main hai; purana wapas aaye to apne aap main nahi banta. Uske chhoote hue rows alag report mein aate hain.
- **Kaam do baar na ho:** achanak shift ke baad adhoore bot kaam (RTD, ticket, SPF, listing, stock) seedha dobara nahi chalenge. Pehle Flipkart pe dekhenge ki ho chuka hai ya nahi.
- **Shift ke baad** nayi copy apne aap banna shuru, taaki hamesha do jagah data rahe.
- **Ginti ki had:** database ka size pakka naapa ja sakta hai. Supabase ka transfer hum khud ginenge (andaza), isliye 70% pe alert rakha hai.

## 7. Data na khoye, secure rahe
1. Data hamesha kam se kam 3 jagah: main, copy, backup file.
2. Backup: 14 din roz ki + 8 hafte ki. Galti se delete hua data bhi wapas aa sake (copy akeli isse nahi bachati, delete wahan bhi pahunch jata hai).
3. Purana database shift ke baad **30 din tak delete nahi**, aur delete sirf Aaditya ki haan se.
4. Backup file upload se pehle encrypt. Database passwords sirf Render ki settings mein; GitHub repo public hai, wahan kabhi nahi.
5. **Encryption key ki ek copy Render ke bahar** (password manager). Key khoyi to encrypted data kisi backup se nahi khulega.
6. Copy 10 minute se zyada peeche ho, ya raat ki backup na bane: usi din alert.
7. Admin mein ek page: main kaun hai, copy kitni peeche, aakhri backup, har limit kitni use hui.

## 8. Risks
- **500 MB se bada data:** abhi ka size pata nahi (database band hai). Files hatane ke baad bhi bada ho to main Aiven banega.
- **Supabase 500 MB ke upar:** requests ruk sakti hain (402); isliye 70% / 85%.
- **5 GB transfer:** hamara asli use naapa nahi gaya. Pehle hafte roz dekhenge.
- **Free plan ki guarantee nahi:** SLA nahi, company limit badal sakti hai. Isi liye teen alag companies.
- **Speed:** Aiven ka region hum nahi chun sakte; us pe site thodi slow ho sakti hai.
- **Client data zyada companies ke paas:** privacy policy mein in providers ka zikr jodna hoga.
- **Zyada hisse, zyada dekhbhaal:** ek paid database simple hai. Neon Launch lagbhag $20/mahina, usme bhi roz ki backup chahiye hogi.

## 9. Kaam ka order (approval ke baad)
1. Files R2 pe, database se poochna kam.
2. Copy, backup aur shifting ka code; test 3 local databases pe: normal shift, achanak band, purana wapas aaya, copy adhoori, galat ginti, ek hi bot kaam do baar nahi.
3. Neon khulte hi: **sabse pehle poori backup**, size naapo, Supabase pe copy, milaan, shift.
4. Aiven copy aur Neon reserve chalu.
5. Live drill: raat ko ek planned shift aur wapas.
6. Pehle 7 din roz limits ki report.

**Aaditya ko karna hoga:** Supabase, Aiven aur Cloudflare R2 ke free account (R2 card maang sakta hai), connection details seedha Render settings mein (chat mein nahi), encryption key password manager mein.

## Sources
[Neon plans](https://neon.com/docs/introduction/plans) · [Neon limits](https://neon.com/faqs/free-plan-limits-and-quotas) · [Supabase database size](https://supabase.com/docs/guides/platform/database-size) · [Supabase pausing](https://supabase.com/docs/guides/platform/free-project-pausing) · [Supabase AUP](https://supabase.com/aup) · [Aiven free Postgres](https://aiven.io/docs/products/postgresql/concepts/pg-free-tier) · [Cloudflare R2](https://developers.cloudflare.com/r2/pricing) · [CockroachDB](https://www.cockroachlabs.com/docs/cockroachcloud/free-trial) · [Free Postgres comparison](https://dev.to/abhijais1/free-postgres-hosting-in-2026-every-free-tier-and-where-each-one-stops-2490)

Neon, Aiven, Cloudflare aur CockroachDB ki jaankari search results se hai (page khud nahi khule); Supabase ke pages seedhe padhe gaye.

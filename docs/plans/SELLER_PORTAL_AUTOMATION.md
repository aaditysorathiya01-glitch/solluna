# Seller-portal automation (interim, until official APIs)

Owner decision, 7 Nov 2026: option B — automated work in Amazon Seller Central and Flipkart Seller Hub through SOLLUNA's own user, until SP-API / Ads API / Flipkart Seller API are approved. The owner accepted the marketplace-policy risk; clients accept it in Terms §6 at every plan purchase.

## Access model
- One SOLLUNA ops user for all clients: Role, Name, Email, Phone from `OPS_USER_ROLE / OPS_USER_NAME / OPS_USER_EMAIL / OPS_USER_PHONE` (defaults: Admin, SOLLUNA Operations, ops@solluna.co.in). Shown to clients on Seller accounts → "Add a new user".
- Client passwords / OTPs are never requested or stored. OTPs arrive in SOLLUNA's own mailbox / SIM.
- AI managers do not get separate marketplace IDs. Manager changes need nothing from the client.
- Status turns CONNECTED only after the invite is accepted and access is confirmed (evidence note).

## Built (7 Nov 2026)
- Terms §6 "Seller account access and automation"; checkout and test activation require the "I agree" checkbox; `Subscription.termsVersion` + `termsAcceptedAt` + audit `terms.accepted`.
- Seller accounts page: step-by-step "Add a new user" with the exact values and copy buttons.

## To build once inputs are ready
| Part | Notes |
|---|---|
| Automation worker | Separate process (never inside HTTP requests); headless Chromium with one persistent, encrypted browser profile per marketplace for the ops login. Cannot run on the Render free preview (512 MB) — needs the production server. |
| OTP reader | Reads OTP mails from the ops mailbox (IMAP, app password stored encrypted in env) — or SMS forwarder for the ops SIM. |
| Account switcher | Selects the client's seller account inside the ops login before each job; aborts if the visible seller ID ≠ the client's saved seller ID. |
| Safeguards | URL allow-list per job type; hard block on bank, payment, settlement, user-permission and account-settings pages; max actions per client per day; human-like pacing; screenshot + log for every action in the audit trail; approvals enforced before price, ads, offers, material listing and order actions. |
| First jobs | Read-only first: order list + label download (daily label processing), inventory / low-stock read, listing status. Writes next: bulk-file uploads (listings, price, stock) after approval. |
| Kill switch | `PORTAL_AUTOMATION=off` stops all jobs; any CAPTCHA, verification prompt or policy warning stops the client's jobs and alerts ops. |

## Inputs needed from the owner
1. Business email on solluna.co.in (Zoho / Google) with the ops mailbox, and IMAP access for the OTP reader. DNS (MX) changes are done by the owner.
2. Ops business SIM / number (`OPS_USER_PHONE`).
3. Test: add the ops email as a user on two different Flipkart seller accounts (one login across many accounts must work), and the same on Amazon.
4. One test seller account per marketplace for building and testing the jobs.
5. Production server (DigitalOcean BLR) — the worker needs more than the free preview.

## Exit
Move each job to the official API as soon as it is approved; then remove portal automation for that job.

## Decision 12 Nov 2026 (owner)
Not waiting for API approvals. Main path = **AI browser on SOLLUNA's server** with the ops login: fixed Playwright steps for known flows, Claude Haiku 5.5 (computer use) only when a page changes or a step gets stuck. Phase 1 = read-only report downloads (Flipkart P&L + CA files, Amazon MTR B2B/B2C + fee invoices), piloted on the owner's own accounts. Browser extension (OPEN_DISCUSSIONS §7) = backup for clients whose server login gets blocked. Client API-keys card removed from the Seller accounts page.
Inputs needed to start the pilot: ops@solluna.co.in mailbox with IMAP app password in the server env (`OPS_MAIL_PASSWORD`), mail provider name, ops user added on the owner's Flipkart and Amazon accounts.

## Ops mailbox (12 Nov 2026)
Google does not offer app passwords on the new solluna.ops@gmail.com, so the bot does not read Gmail. Cloudflare Email Routing sends ops@solluna.co.in to a Worker (`platform/deploy/cloudflare/ops-mail-worker.js`) that forwards a copy to Gmail and posts the mail to SOLLUNA (`/api/ops-mail/inbound`, secret header). OTPs are stored encrypted for 10 minutes and shown once (Admin → Ops mailbox); the AI browser will read them through the same service. `OPS_MAIL_USER` / `OPS_MAIL_PASSWORD` are no longer needed.

## Accepting client invites (19 Nov 2026)
Always open the invite from solluna.ops@gmail.com in an **Incognito window** and sign up / sign in as ops@solluna.co.in. Accepting while another Amazon login is open links the invite to the wrong account ("accepted with an email address other than the one that was invited"): reject that one, re-invite, accept again in Incognito. After access works, mark the pipeline step "SOLLUNA accepts the invite and verifies access" done in Ops; the manager then confirms to the client.

## Flipkart mapping bot (built 21 Nov 2026)
- Trigger: a client submits the Flipkart Mapping form → the bot starts at once (`PORTAL_BOT_AUTO=off` disables). Admin → Portal bot → "Run again" re-runs.
- Recipe (no AI call): Listings in Progress → FSN in "Create listings using products available on Flipkart" → START SELLING → Selling Information form; 26 fields filled by their `name` (`apps/api/src/portal/flipkart-mapping.service.ts`).
- Safety mode: the bot stops before Submit and saves screenshots (`PortalRun`, status READY). The owner approves in Admin → Portal bot. Only then a second run fills the same values, clicks Submit and waits for Flipkart's "Listing added successfully" confirmation (evidence; mapped offers go straight to My Listings, not Listings in Progress). A changed client form blocks approval.
- After a verified submit: mapping EXACT_VERIFIED + FSN, tasks UNDER_MARKETPLACE_REVIEW (never ACTIVE), pipeline "map" step done, manager tells the client it is in Flipkart QC.
- Any value Flipkart does not offer (e.g. a tax code or procurement type not in its list) stops the run with the reason; nothing is submitted.
- **Auto-submit (owner, 21 Nov 2026):** the first live run passed, so the owner removed per-listing approval: the bot fills, screenshots, submits and verifies on its own. The client's own submitted mapping form is the instruction. `PORTAL_BOT_REVIEW=on` restores the stop-before-Submit review.
- **Live check (21 Nov 2026):** 15 minutes after Submit, then every 3 hours for 14 days, the bot opens My Listings → Active searched by SKU (`#dashboard/listings-management?listingState=ACTIVE&listingsSearchQuery=<SKU>`). SKU row present → run LIVE, tasks and request COMPLETED with that evidence, pipeline "Flipkart confirms" = LIVE, manager confirms to the client. Admin → Portal bot → "Check live now" runs it at once.
- Open point: when the ops user serves several Flipkart sellers, the bot must switch to the client's seller account first (top-right account selector). Today only one seller (InfiniteMultitrade) is connected.
- **Amazon login macro (23 Nov 2026):** `{"login":"AMAZON"}` signs ops@solluna.co.in in to Seller Central India (email → password → 2-step code → account picker India). Needs Render env `OPS_AMAZON_PASSWORD` and, for the 2-step code, `OPS_AMAZON_TOTP_SECRET` (the authenticator-app key shown when 2-Step Verification is set up with "Authenticator app"). A captcha stops the bot (never solved). The Amazon mapping recipe is learned with the probe once these are set.
- **Amazon mapping (23 Nov 2026):** offer form `/interactive/listing/workflow/offer?asin=…&conditionType=new` (Katal components). Fills SKU, HSN, channel, Quantity (Self Ship), price, MRP; B2B toggle is not used (crashed the form without Amazon Business). Success = "Listing submitted / All done". Live check: Manage All Inventory by SKU. **"Missing Offer" glitch** (owner's fix): Fix → Product Identity → Submit Edits with no change; the bot does it up to 2 times, then the team is told.
- **Flipkart report files (25 Nov 2026, owner's links):** on/after the 25th (IST) the bot opens a `ReportFetch` per connected Flipkart client for last month: Reports Centre direct links (Fulfilment Reports → Orders; Payment Reports → Settled Transactions), custom date range (month; next month 1st–20th), SUBMIT. Checks after 2, 10, 30 min, then every 30 min (48 h max); a row that says Generated is downloaded from Flipkart's `/napi/metrics/bizReport/downloadReport/` response, saved as an INTERNAL document, and the order-wise P&L is built as a draft. Admin: `POST /admin/portal-bot/reports {organizationId, period}`. `PORTAL_BOT_REPORTS=off` stops it.
- **Flipkart CA files (25 Nov 2026, owner's links):** same method from the 5th (IST) for last month: Tax Reports → GSTR return report, Sales Report, TDS (whole month). Saved as CLIENT documents of kinds FLIPKART_GSTR_REPORT / FLIPKART_SALES_REPORT / FLIPKART_TDS, then the CA pipeline's team step for that month is completed (the manager tells the client). `ReportFetch.purpose` = PL | CA; admin `POST /admin/portal-bot/reports {organizationId, period, purpose: "CA"}`.
- **Flipkart new listing — brand step (28 Nov 2026):** Check Brand with the client's exact brand. "Gated brand", "Popular brand name caution" (look-alike) and "Not accepting currently" stop the bot; for a real request the manager tells the client (check spelling / full name; if right → brand approval, offered as the BRAND_APPROVAL pipeline).
- **Flipkart brand approval (29 Nov 2026, not tested live yet):** everything in Manager Chat Support (brand, FSN, document type, the client uploads the document in chat, requirements confirmed). When the pipeline reaches the team "apply" step the bot applies: Listings in Progress → FSN → Apply for Approval → document type → upload the client's chat document → Apply → saves Flipkart's request ID, and the manager tells the client. On any problem the team is notified and applies by hand. `PORTAL_BOT_BRAND=off` stops it.
- **Flipkart new listing — product details (owner, 29 Nov 2026):** after the brand, "Create new listing" opens a draft (`requestId=REQ…` in the URL, kept on the run). The bot uploads the client's photos (WebP → JPG in the bot's browser), reads every field of the three tabs (Price/Stock/Shipping, Product Description, Additional Description: label, mandatory star, Flipkart's own options and units) and fills them from (1) the client's form, (2) the client's earlier answers, (3) the product name + description via Haiku — only facts the text supports, only Flipkart's options. Colour, licence/registration numbers, barcodes, dates, quantities, sizes and maker details are never guessed. Mandatory fields still blank become **Information needed** on the client's request in Listings & Mapping (the manager points them there); the answers are checked against Flipkart's options and the bot continues on the same draft. Every run ends with Save & Go Back. **The admin approves before Send to QC** (Admin → Portal bot → Approve & Send to QC); the bot re-checks that no mandatory field is blank first. Code: `apps/api/src/portal/flipkart-listing.service.ts`, `fk-listing-form.ts`, `fk-listing-plan.ts`. `PORTAL_BOT_NEW_LISTING=off` stops the automatic start on form submit.

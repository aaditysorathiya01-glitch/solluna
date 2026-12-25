# Missing features

| Feature | Value to the seller | Today | Status |
|---|---|---|---|
| Flipkart SPF claims | Money back for damaged, fake or incomplete returns | Client claim form, bot and results in Returns & SPF. Steps: `.claude/skills/marketplace-support-communication/references/flipkart-spf-claim.md` | **Done 22 Dec 2026 in the owner's chat; the daily run must not change it.** Open: answering "Awaiting your Response" |

## Fast Flipkart copies (22 Dec 2026)

Built and live. One real copy sent to QC in 24 seconds (KOTONS XXL 40X1 - 3); three more saved as drafts in 54 seconds including login. Still to confirm: Flipkart's QC result, then a full batch.

## Ranked gaps (daily run, updated 25 Dec 2026)

Ranked by value to a Growth / Premium seller. "Today" = what the code really does (a prompt or skill line is not a feature). Sources: plan matrix, `.claude/skills/`, `platform/` code, OPEN_DISCUSSIONS §9–10.

| # | Gap | Value to the seller | Today | How it would work | Status | Questions |
|---|---|---|---|---|---|---|
| 1 | **Listing Health Monitoring** (Growth promise) | Inactive / blocked / out-of-stock listings lose sales silently; seeing them the same day saves orders | Nothing until 23 Dec | Daily 7 PM read-only check of My Listings + Inventory Health → counts, problem listings, "new" marker, owner alert, client card, manager tool | **Phase 1 built 23 Dec, phase 2 built 24 Dec**: exact state counts and non-active listings from Flipkart's own list data, active listings with 0 stock (not buyable). Owner 24 Dec: behind a Health check button; content = listing quality tips (Product Quality Insights, Seller Lens) and keywords each title misses (Search Trends), counts dropped from the panel. Next: first real run check by the owner, Flipkart's reason for inactive/blocked listings, Amazon | Do the counts match Seller Hub after a Check now? Should the client also get a chat message for a new problem (new client message → owner's yes)? |
| 2 | Seller switching guard on Flipkart bots (OPEN_DISCUSSIONS §9.5) | With a 2nd Flipkart client, a bot could act on the wrong seller | Amazon CA bot refuses a store-name mismatch; Flipkart bots have no check | Read the seller name shown in Seller Hub before any bot work; stop with an alert if it is not the client's store | **Done (found 25 Dec)**: `PortalBotService.flipkartLogin` already checks the open seller, signs out and picks the client's seller in the picker, and stops when the seller does not match. My 23 Dec row was wrong. | — |
| 3 | Competitor & Price Monitoring (Growth promise) | Know when a rival undercuts or goes out of stock | Nothing | Client lists rival FSNs/ASINs; daily read of the public product pages (price, offers, stock) → change alerts and a table | Not started; **needs owner** | May the bot read public flipkart.com / amazon.in product pages for this? How many rivals per plan? |
| 4 | Reviews & ratings watch | Bad reviews and quality flags cut ranking | Profile check reads Product Quality Insights once a day into the owner chat only | Store daily rating / quality issues per listing (like #1), alert on a new low rating or quality issue | Not started | — |
| 5 | Ads monitoring (Growth promise) | Spend without sales goes unseen | Ads spend vs payment match (flipkart-ads.service); no daily campaign view | Daily read of Campaign Manager (read only): spend, ROI, paused campaigns, alerts | **Phase 1 built 25 Dec**: daily 8 PM read, campaigns as shown, flags (spend with no sales, not running), owner alert, Reports → Ads check, manager tool `ads_check`. Next: owner's ROI cut-off, period choice, Ads Recommendations page. **25 Dec (owner):** campaign from a budget: plan built (products, days, budget split, include + negative keywords); the learning bot read all Ads pages on 25 Dec but not the create form (button name differed, fixed, needs a deploy); launch waits for those steps and the owner's yes (`.claude/skills/ads-management/references/flipkart-campaign-plan.md`) | What ROI (or ROAS) should count as a loss for your clients? Should the client get a chat message for a flag (new client message → owner's yes)? |
| 6 | Promotions (Growth promise) | Missing offers Flipkart recommends | Nothing | Daily read of Offers page → list of recommended offers with margin check; opting in = marketplace action → owner's yes + client approval | Not started; opt-in **needs owner** | — |
| 7 | Stock for Amazon orders and returns (OPEN_DISCUSSIONS §10) | Stock is wrong for clients selling on Amazon | Flipkart only | Same as Flipkart stock bot on Amazon Orders / Returns pages | Not started | Amazon pages to read (owner to show) |
| 8 | Amazon case replies + final send (§10) | Amazon complaints are slow | Case form filled, not sent; replies not read | Build with the first real Amazon complaint (owner) | Waiting for owner | — |
| 9 | SPF "Awaiting your Response" | Claims die when Flipkart asks for more | Not answered | — | **Owner-only (SPF must not be changed by the daily run)** | — |
| 10 | Ticket card "new update" marker (§10) | Client misses Flipkart replies | "New reply" on the ticket card and the Dashboard, per user | — | **Done 25 Dec 2026 (main chat)** | — |

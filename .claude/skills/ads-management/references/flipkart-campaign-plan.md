# Flipkart ad campaign from a budget (owner, 25 Dec 2026)

The client gives the total **budget** and chooses **how many days or months** the ads run: Kabir asks, suggests 7 days, and the client's choice stands (owner, 25 Dec 2026). Everything else (which products, keywords, campaign setup) the bot decides. Keywords use the keyword method the owner taught: **include** keywords that fit the product, **exclude / negative** keywords that are not about the product.

## Built (25 Dec 2026): the plan, nothing on Flipkart
Code: `platform/apps/api/src/portal/flipkart-ads-plan.service.ts` (PortalRun kind `FLIPKART_ADS_PLAN`, status PLANNED).

1. **Trigger:** client tells the manager a budget ("5000 ka ads chalao") and, when asked, the days → client tool `plan_flipkart_ads`; or the owner in the private chat → owner tool `plan_flipkart_ads` (`budget_inr`, `days`, optional `item`). Plan check: Growth / Premium (`ADS_MANAGEMENT`).
2. **Products:** the product the client named; otherwise up to 3 best sellers (units per month from the latest two P&L months) that made a profit before ads in the last Flipkart P&L and have stock for the campaign (at most 15 days are required; a longer campaign gets a note). Items left out are named in the plan.
3. **Days and daily budget:** the client's days; daily = budget before GST ÷ days, at least ₹300, and at least **₹1,000 per campaign** (Flipkart's Total Budget Limit, seen 1 Jan 2027; `ADS_MIN_TOTAL_INR`). The total limit is used because only it keeps the spend inside the client's budget. One campaign per product. 1 to 3 days therefore need ₹1,180 in all. Flipkart's budget box is without tax, so the client's total is divided by 1.18 first: the total with GST never goes above what the client said (7 days need at least ₹2,478). Below that nothing starts: Kabir tells the client what those days would cost, or how many days the budget covers.
4. **Budget per product:** by share of units sold; a product whose share is under the daily minimum is dropped and the rest share the budget.
5. **Keywords per product:** a shopper's search phrase is made from the item, its SKUs and product names; Flipkart Search Trends research runs on it (keyword research skill: 1,000+ weekly searches, other brands turned generic). From that list:
   - **Include:** up to 25 that a buyer of exactly this product types, highest searches first.
   - **Negative:** up to 25 about a different product, size, gender or use, plus every other-brand search found (brand rule: never target another brand).
6. **Output:** the plan is posted in the owner's private chat (products, ₹ per product and per day, stock days, include and negative lists). The client is told only that SOLLUNA is preparing the plan.

### Money rules (owner, 25 Dec 2026), no exceptions
- **Ads wallet:** only the client adds money. The bot never tops it up, never opens the add-money page and never uses an ad-credit plan. When the balance is lower than the campaign needs, it tells the client the balance and the amount missing, and waits.
- **Pay Later:** the bot never turns on Flipkart Ads Pay Later. Before any campaign is sent the bot must read that the wallet is the way to pay and Pay Later is off; if Pay Later is preselected or is the only choice, it stops and reports to the owner. A client who asks for it is told to do it on Seller Hub themselves.
- In code: `ADS_MONEY` in `flipkart-ads-explore.service.ts` lists the words no ads bot may click; the launch bot must use it.

### Bot defaults the owner may change
- 3 products at most, and the 15-day stock rule. Minimum ₹300 a day is the owner's number (`ADS_MIN_DAILY_INR`).

## What ROI is a loss (research, 25 Dec 2026)
Flipkart's ROI = ad sales ÷ ad spend. There is no official "good ROI" from Flipkart, and seller guides disagree (3x to 8x), so SOLLUNA does not use one number for everybody. **Break-even ROI = order value ÷ profit before ads**, per product, from the client's own Flipkart P&L (`adsBreakEven` in `orders-pl.service.ts`): a product that keeps 30% breaks even near 3.3, one that keeps 15% near 6.7. Below break-even the ads lose money. The plan shows it for each product; "estimated" when the purchase cost is not confirmed, "not known" when it is missing.

From seller guides, not confirmed on Flipkart's own pages:
- **PLA** (sponsored tile in search) is the usual first campaign; **PCA** (a shelf of products) is added once PLA holds its ROI and the listing has reviews.
- **CPC** gives more views; **Smart ROI** aims at a target ROI and shows less. Flipkart's own seller page suggests Smart ROI for low-margin and well-converting listings. A target set too high does not spend.
- Negative keywords are said to be possible on PLA (guides say up to 200). Smart ROI is said to take no keywords, so the include / negative lists would need a PLA CPC campaign.
- ROI may count orders that come back later, so judge high-return products against profit after returns (the formula above does).
- One guide advises at least 7-10 days before judging a campaign.
Sources: https://seller.flipkart.com/flipkart-ads · https://blooprint.in/blog/flipkart-ads-guide/ · https://blooprint.in/blog/flipkart-pla-vs-pca/ · https://blooprintai.in/guides/flipkart-ads-mistakes/ · https://swcybernetics.in/knowledge-base/flipkart-advertising-guide-2026 (read as search summaries, not opened).

## Learning the Ads section (owner, 25 Dec 2026: "khud seekh lo, sirf aakhri Create campaign mat dabana")
This session has no Seller Hub login (credentials live only on the server), so a server bot learns it: `platform/apps/api/src/portal/flipkart-ads-explore.service.ts` (owner tool `explore_flipkart_ads`; also runs once after a deploy between 2 and 4 PM IST if not run in 7 days). It opens every allowed Ads page and its tabs, opens the create-campaign form from the campaign list (the only "create" button it may press), records each step's fields, options, buttons and the page's own requests, tries each option, and presses Next at most twice with the form empty. It never presses create / launch / submit / save / confirm / pay / wallet / delete / pause / edit / apply / yes / ok / claim and similar. Output: PortalRun `FLIPKART_ADS_EXPLORE` (screenshots), owner-chat summary, server log `[ads-explore]`. The steps below are written from that output.

### What the bot saw (first run, 25 Dec 2026, 15 screens)
- **Campaign Manager** (`#dashboard/ads/campaigns`): button **Create Campaigns** (plural); tabs All Campaigns, Budget Exhausting, Sort by ROI, Live Report; filters Ad Formats, Status, More Filters, date (7 / 30 days, custom). Columns: Campaign Name, Date, Budget, Ad spends, Remaining Budget, Views, Clicks, Total Units sold, Total Revenue, ROI, CTR, CVR. Budget Exhausting adds Remaining Time, Recommended Budget Limit, Est. Additional Time, Est. Additional Revenue.
- **Ad products with their own report tab:** PLA and PCA. PLA reports show Budget Type, Campaign Type, Campaign Budget, Avg. CPC, Consumed Budget. Other Reports: Ad Product, Report Type, Date, Download (one month at most).
- **Recommendation Center:** "Boost your sales" = ready campaigns per category, each with a listing count, a daily budget and **Review**; the smallest daily budget shown was ₹300. **Quick Campaign:** covers the entire catalog, "Assured min ROI", ₹300 daily budget, **Launch Campaign**.
- **New Listings Launchpad:** for newly added listings, "10,000 views per listing", pay for clicks only; starts with **Add products**.
- **Keyword Planner:** choose a Category, filter by Keyword Type; table Matching Keywords, Match Type, Avg. Volume, Your CVR, Your SOV, Your Bid; own **Create Campaign** button.
- **Smart Rules:** campaign-level budget rules (Create new rule). **Ads Offers:** For Your Campaigns, For Your Wallet; Available / Ongoing / Expired.
- **Create Campaigns opens a type choice first** (second run, 25 Dec 2026; `…/ads/campaigns?&create=true`, "Create Custom Campaigns"). The choices are cards, not buttons:
  - **Product Listing Ads (PLA):** shows products to relevant or high-intent customers.
  - **PCA:** by user intent, on Search, Browse, Homepage and Product Page; pays per click (CPC); allows branding.
  - **PCA Spotlight:** guaranteed top slot on Search; pays per 1,000 views (vCPM), for selected keywords.
  - Below them "Campaign Recommendations": single-click campaigns made by Flipkart.
- **PLA form** (`…/ads/campaigns/seller-pla/create`, "New PLA Campaign", third run 25 Dec 2026), 3 steps: **1 Campaign Details → 2 Adgroup Details → 3 Review**. Buttons on step 1: Discard Campaign, Continue. Step 1:
  | Box | What it is |
  |---|---|
  | Campaign Name (`campaignName`) | free text |
  | Campaign Type (`costModel`) | **CPC (Cost Per Click)** or **SmartROI** |
  | Campaign Duration | from, to, or **No End Date** (`budgetEnds`) |
  | Budget | Corrected 1 Jan 2027: a switch between **Daily Budget Limit** (the box says min ₹300; end date box reads "No End Date") and **Total Budget Limit** (min ₹1,000; the end date box reads "Till Budget Ends"). SmartROI shows the total limit only; "The campaign budget is **exclusive of tax**" |
  | Add Budget Rule | optional, new |
  | Choose Products | list of the seller's listings with SKU ID, Quality Score, Selling Price, Stock, Views, Clicks, Units, CTR, CVR; search by SKU ID, filters Category / Date Added, one checkbox per listing (named by listing ID, `LST…`), Include Variants, Upload Listing IDs, Use Template |
- **PCA and PCA Spotlight** answered "Unable to fetch Campaign details" on this account; PLA is the type to build.
- **Fourth run (1 Jan 2027, live):** stayed on step 1: the first 40 of 179 listings were out of stock on Flipkart and the bot took no product; its "step 2 / 3" screens are step 1. Since then it looks for a product in stock on every page of the list, fills the minimum the box itself names, and notes Flipkart's complaint when a step is not accepted.
- **Not seen yet:** step 2 (ad group: bids, keywords, negative keywords) and step 3 (Review, payment, last button). The next run fills step 1 with throw-away values to open them; every saving request to Flipkart Ads is stopped inside the bot's browser (`isAdsWrite`), so nothing can be created, and the last button is never pressed.

## Not built: launching the campaign
Creating the campaign on Flipkart spends the client's money and changes their account, so it is built on a separate `feature/` branch and deployed only with the owner's yes. The Campaign Manager create steps are **not known** and are never guessed.

Still needed before it can be built (1-3 from the learning bot's next run):
1. Ads → Campaign Manager → create: which campaign type for a new product (e.g. PLA / product ads), the screens in order, and the name of every box.
2. Where products / FSNs are chosen, where the daily or total budget and dates go, and where include and negative keywords go (keyword or automatic targeting, match types).
3. The last button, and what Flipkart shows when the campaign is live.
4. ~~Approval~~ **decided (owner, 25 Dec 2026: "Ad budget hi client ka confirmation hoga"):** the budget the client states is the confirmation. No second approval. It is saved as an approved `AD_BUDGET` approval (client's messages, amount, days, product if named); the launch must use it once and never go above the total.

Still open with the owner: whether break-even ROI per product is the loss limit for alerts, and whether clients get ad alerts.

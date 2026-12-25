# Flipkart ad campaign from a budget (owner, 25 Dec 2026)

Owner's words: the client gives only the **budget**. Everything else (how many days, which products, keywords, campaign setup) the bot decides. Keywords use the keyword method the owner taught: **include** keywords that fit the product, **exclude / negative** keywords that are not about the product.

## Built (25 Dec 2026): the plan, nothing on Flipkart
Code: `platform/apps/api/src/portal/flipkart-ads-plan.service.ts` (PortalRun kind `FLIPKART_ADS_PLAN`, status PLANNED).

1. **Trigger:** client tells the manager a budget ("5000 ka ads chalao") → client tool `plan_flipkart_ads`; or the owner in the private chat → owner tool `plan_flipkart_ads` (`budget_inr`, optional `item`). Plan check: Growth / Premium (`ADS_MANAGEMENT`).
2. **Products:** the product the client named; otherwise up to 3 best sellers (units per month from the latest two P&L months) that have stock for at least 15 more days (Stock tab). Items with less stock are left out and named in the plan.
3. **Days and daily budget:** 14 days; if that gives less than the minimum daily budget, fewer days (never under 7); below 7 days at the minimum the plan is refused as too small.
4. **Budget per product:** by share of units sold; a product whose share is under the daily minimum is dropped and the rest share the budget.
5. **Keywords per product:** a shopper's search phrase is made from the item, its SKUs and product names; Flipkart Search Trends research runs on it (keyword research skill: 1,000+ weekly searches, other brands turned generic). From that list:
   - **Include:** up to 25 that a buyer of exactly this product types, highest searches first.
   - **Negative:** up to 25 about a different product, size, gender or use, plus every other-brand search found (brand rule: never target another brand).
6. **Output:** the plan is posted in the owner's private chat (products, ₹ per product and per day, stock days, include and negative lists). The client is told only that SOLLUNA is preparing the plan.

### Bot defaults the owner should confirm
- Minimum daily budget ₹300 (owner, 25 Dec 2026: Flipkart's minimum; `ADS_MIN_DAILY_INR`).
- 14 days default, 7 days minimum, 3 products maximum, 15 days of stock required.

## Learning the Ads section (owner, 25 Dec 2026: "khud seekh lo, sirf aakhri Create campaign mat dabana")
This session has no Seller Hub login (credentials live only on the server), so a server bot learns it: `platform/apps/api/src/portal/flipkart-ads-explore.service.ts` (owner tool `explore_flipkart_ads`; also runs once after a deploy between 2 and 4 PM IST if not run in 7 days). It opens every allowed Ads page and its tabs, opens the create-campaign form from the campaign list (the only "create" button it may press), records each step's fields, options, buttons and the page's own requests, tries each option, and presses Next at most twice with the form empty. It never presses create / launch / submit / save / confirm / pay / wallet / delete / pause / edit / apply / yes / ok / claim and similar. Output: PortalRun `FLIPKART_ADS_EXPLORE` (screenshots), owner-chat summary, server log `[ads-explore]`. The steps below are written from that output.

### What the bot saw (first run, 25 Dec 2026, 15 screens)
- **Campaign Manager** (`#dashboard/ads/campaigns`): button **Create Campaigns** (plural); tabs All Campaigns, Budget Exhausting, Sort by ROI, Live Report; filters Ad Formats, Status, More Filters, date (7 / 30 days, custom). Columns: Campaign Name, Date, Budget, Ad spends, Remaining Budget, Views, Clicks, Total Units sold, Total Revenue, ROI, CTR, CVR. Budget Exhausting adds Remaining Time, Recommended Budget Limit, Est. Additional Time, Est. Additional Revenue.
- **Ad products with their own report tab:** PLA and PCA. PLA reports show Budget Type, Campaign Type, Campaign Budget, Avg. CPC, Consumed Budget. Other Reports: Ad Product, Report Type, Date, Download (one month at most).
- **Recommendation Center:** "Boost your sales" = ready campaigns per category, each with a listing count, a daily budget and **Review**; the smallest daily budget shown was ₹300. **Quick Campaign:** covers the entire catalog, "Assured min ROI", ₹300 daily budget, **Launch Campaign**.
- **New Listings Launchpad:** for newly added listings, "10,000 views per listing", pay for clicks only; starts with **Add products**.
- **Keyword Planner:** choose a Category, filter by Keyword Type; table Matching Keywords, Match Type, Avg. Volume, Your CVR, Your SOV, Your Bid; own **Create Campaign** button.
- **Smart Rules:** campaign-level budget rules (Create new rule). **Ads Offers:** For Your Campaigns, For Your Wallet; Available / Ongoing / Expired.
- **Not seen yet: the create form.** The first run looked for "Create Campaign" and the button reads "Create Campaigns", so the form was never opened. Fixed in code; the next run after a deploy opens it. Unknown until then: campaign types offered, the steps, every field and which are required, where products, budget, dates, keywords and negative keywords go (and whether negative keywords exist at all), and the last button.

## Not built: launching the campaign
Creating the campaign on Flipkart spends the client's money and changes their account, so it is built on a separate `feature/` branch and deployed only with the owner's yes. The Campaign Manager create steps are **not known** and are never guessed.

Still needed before it can be built (1-3 from the learning bot's next run):
1. Ads → Campaign Manager → create: which campaign type for a new product (e.g. PLA / product ads), the screens in order, and the name of every box.
2. Where products / FSNs are chosen, where the daily or total budget and dates go, and where include and negative keywords go (keyword or automatic targeting, match types).
3. The last button, and what Flipkart shows when the campaign is live.
4. ~~Approval~~ **decided (owner, 25 Dec 2026: "Ad budget hi client ka confirmation hoga"):** the budget the client states is the confirmation. No second approval. It is saved as an approved `AD_BUDGET` approval (client's message, amount, product if named, valid 7 days); the launch must find it unexpired, never go above the total, and use it once.

Still open with the owner: from which ROI an ad counts as a loss, and whether clients get ad alerts.

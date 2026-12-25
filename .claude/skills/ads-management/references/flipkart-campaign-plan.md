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

## Not built: launching the campaign
Creating the campaign on Flipkart spends the client's money and changes their account. Per the owner's daily-run rule, this needs the owner's yes and must be built on a separate `feature/` branch, not deployed. The Campaign Manager create steps are **not known** and are never guessed.

To build it, the owner shows once (screenshots or a screen recording, like the SPF claim):
1. Ads → Campaign Manager → create: which campaign type for a new product (e.g. PLA / product ads), the screens in order, and the name of every box.
2. Where products / FSNs are chosen, where the daily or total budget and dates go, and where include and negative keywords go (keyword or automatic targeting, match types).
3. The last button, and what Flipkart shows when the campaign is live.
4. Whether the client's budget message is the approval (like "500ML 0 kar do"), or the client confirms the plan in the dashboard first (CLAUDE.md: ad spend needs approval).

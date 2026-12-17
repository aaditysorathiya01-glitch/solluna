# SOLLUNA — Repository Context

Two things live in this repo. Know which one you are touching.

| Path | What | Rule |
|---|---|---|
| `/` (`index.html`, `style.css`, `script.js`, `images/`, `CNAME`) | **Live website** for solluna.co.in (GitHub Pages) | Don't modify unless the task is explicitly about the website. |
| `.claude/skills/` | **29 SOLLUNA operating skills** — 1 orchestrator + 28 specialist services | Source of truth for *how* each service is delivered. |
| `docs/plans/` | Plan matrix (`SOLLUNA_Marketplace_Management_Plans.txt`) + platform build plan | Plan matrix = source of truth for *what* each plan includes. |
| `platform/` | SOLLUNA 2.0 marketplace-management SaaS (Next.js + NestJS + Prisma + BullMQ) | Build here. |

## Operating priority: Skills & Connectors first
1. **Any client/service task → start with `solluna-skill-orchestrator`.** It classifies the request, checks the plan, routes to the specialist skill, enforces approvals.
2. Specialist skills execute; never improvise a process a skill already defines.
3. Before adding any dependency, tool, API or integration, check `docs/connectors.md`. Reuse or combine existing connectors first; research alternatives only when nothing existing can do it.
4. Never claim a skill or connector ran if it isn't installed or connected.

## Plans (from the plan matrix)
**Reseller ₹1,999 · Growth ₹4,999 · Premium ₹9,999** — Amazon + Flipkart only.
- New listings 3 / 25 / Unlimited per marketplace per billing month.
- Call support — / On Request / Priority.
- Growth+: ads, promotions, low stock, competitor and price monitoring, listing health, inventory planning, shipping labels, daily label processing.
- Premium only: personalized thank-you notes, custom thank-you design, and the 6 strategy services.
- Label Cropping Tool (all plans): Reseller manual crop · Growth auto + manual · Premium auto + specialised (SKU line, sort, picklist) + manual.

## Single source of truth chain
`plan matrix` ↔ `platform/packages/permissions/src/features.ts` (29 keys, each → one skill; LABEL_CROPPER shares shipping-label-generation) ↔ `.claude/skills/<skill>` ↔ orchestrator directory.
Run `cd platform && npm run verify:skills` after changing any of them; it fails on drift.

## Platform non-negotiables
1. **Tenant isolation:** every tenant row has `organizationId`; every query is scoped by it.
2. **Plan limits live in the DB** (`PlanFeature`, admin-editable) and are enforced in the API (`checkEntitlement`), never by hiding UI. If the plan can't be verified, the result is `PENDING_VERIFICATION`.
3. **Approvals** (`Approval` model) are action-specific and required before: ad spend or budget changes, purchases, marketplace fees, price or offer changes, material listing changes, consequential order actions, third-party data sharing, and out-of-plan work.
4. **Status is evidence-based:** never mark ACTIVE, COMPLETED or OPTED_OUT without marketplace confirmation.
5. **Payments:** activate only after Razorpay server signature check + webhook. Prices are **GST-exclusive** (18% added); every verified payment issues a GST tax invoice (`apps/api/src/billing/gst.ts`).
   - **Promo codes** (owner, 16 Nov 2026; replace the preview "activate without payment" button): created by the super admin (Admin → Promo codes). 100% off starts the plan without a payment or invoice (audited `promo.free_activation`); less than 100% lowers the Razorpay amount and the invoice's taxable value. One use per client; plan list, max uses, expiry, on/off.
6. **Credentials & seller-portal access** (rule changed by the owner, 7 Nov 2026):
   - Never ask clients for their marketplace passwords or OTPs. Clients only "Add a new user": SOLLUNA's own ops user (`OPS_USER_*`, default ops@solluna.co.in), whose OTPs come to SOLLUNA.
   - Only exception (owner, 8 Nov 2026): **opening a NEW seller account** for a client (in the client's own name, mobile and email). In that pipeline only, the client may send sign-up OTPs and an account password (or SOLLUNA creates a temporary one). OTPs never reach the model, are stored encrypted for 10 minutes and deleted when the team reads them; passwords / bank numbers are encrypted, viewing is audited, and they are deleted when the client has changed the password after SOLLUNA gets admin access. Code: `apps/api/src/chat/pipelines.ts`, `pipeline.service.ts`.
   - Interim, until official APIs are approved: SOLLUNA may run browser automation in Seller Central / Seller Hub with that ops login, only for clients who accepted Terms §6 (recorded per purchase as `Subscription.termsVersion`). Safeguards are mandatory: no bank, payment, settlement or user-settings pages; approvals before consequential actions; daily action limits; every action logged. Plan: `docs/plans/SELLER_PORTAL_AUTOMATION.md`.
   - Ops mailbox (12 Nov 2026): ops@solluna.co.in → Cloudflare Email Worker → `POST /api/ops-mail/inbound` (secret header). OTPs encrypted 10 min, one read, never shown to the model. Code: `apps/api/src/ops-mail/`.
   - Flipkart Reports Centre (owner, 25 Nov 2026): the bot may request and download the Orders report and Settled Transactions (settlement) reports there; bank, payout and settings pages stay blocked. Monthly P&L and performance reports for the previous month are built on/after the **20th** (owner, 9 Dec 2026, Amazon and Flipkart; was the 25th); CA files on the 5th.
   - Amazon P&L files (owner, 8 Dec 2026): the bot may request and download Order reports → All Orders (Event Date = the month) and Payments → **Reports Repository** (`/payments/reports-repository` only) → Transaction, All (Unified), the month + next month to the 20th. Every other payments, bank, disbursement and settings page stays blocked. Code: `apps/api/src/reports/amazon-orders-pl.ts`.
   - Flipkart mapping bot (owner, 21 Nov 2026): submits on its own after filling from the client's submitted mapping form (no per-listing owner approval); stops before Submit on any value Flipkart does not offer; verifies Flipkart's "Listing added successfully" confirmation after Submit. If Flipkart rejects the MRP with "Average price is N" and N is above the selling price, the bot sets MRP = N and submits again; a SKU Flipkart already has on another listing gets the next number (owner, 15 Dec 2026). A failed mapping shows Flipkart's reason on the client's request and alerts the owner. `PORTAL_BOT_REVIEW=on` restores review. Code: `apps/api/src/portal/flipkart-mapping.service.ts`.
   - Flipkart new listing (owner, 14 Dec 2026): client form (or the owner gives the details in the private manager chat and the manager fills that form, tool fill_listing_form) → bot keyword research (Search Trends, 1K+ weekly searches, no other brand) → owner makes the images and uploads them in Admin → Task queue (task "Make listing images", private-chat save_listing_images stays as fallback) → bot creates the listing and sends it to QC itself (PORTAL_BOT_LISTING_REVIEW=on restores approval); every listing gets its own Model Name (Haiku writes it like the owner's examples, e.g. "Maxi Cottony Leak Lock Gel Sanitary Pads for Women XXL 320mm": product type + 2-4 true details from the name, description and features, worded differently each time, no brand, never repeated for the seller); if Send to QC stays grey the bot presses Save & Go Back, opens Listings in Progress, presses Continue on that SKU and then Send to QC (owner, 15 Dec 2026); SKU = BRAND SIZE QTYxPACKS - N (N never repeats, starts after listings made outside SOLLUNA); a blank Seller SKU gets one automatically (Haiku picks the base, reusing the seller's own pattern such as "1L" when one fits; N is the next after every SKU known from products, P&L, costs, stock mapping, forms and bot runs) and if Flipkart says the SKU is already used the bot takes the next number (owner, 15 Dec 2026); every template copy also gets its own description wording with the same facts (Haiku); keywords given by the owner or client are checked too (other brand → generic or dropped) and merged with the researched ones; when the owner filled the form from the private chat, its photos are the listing images and the bot asks the owner (private chat), never the client; a value that looks wrong is asked, never dropped; "create this template" saves the listing (form, answers, checked keywords) and "make N listings" submits N copies (next SKU number, own model name made by Haiku, no new keyword research) in paste mode (the values Flipkart kept on the template listing are pasted; no description planning, no optional questions); Send to QC is pressed after opening the Image addition tab → bot reads the QC result at 10 AM / 6 PM IST → manager tells the client. Code: `apps/api/src/portal/flipkart-listing.service.ts`.
   - Bot waiting rule (owner, 11 Dec 2026): never keep a cloud browser open while a marketplace prepares a file or report. Request, close the browser, then reopen a fresh one after 30 s, 1, 5, 10, 20 min and every 20 min after (`nextWaitMs` in `apps/api/src/portal/portal-bot.service.ts`).
   - Stock (owner, 11 Dec 2026): client enters opening stock once (Stock tab, items from the P&L SKU → item mapping). Bot reads Flipkart Orders → To Dispatch at **1 PM IST** (stock out, once per order item) and Returns → Handed Over at **4 PM IST** (stock in, once per return). Read only. Code: `apps/api/src/stock/`.
   - Keyword research (owner, 12 Dec 2026): never list another brand's keyword; "stayfree xxl pads" becomes "xxl pads" + "<our brand> xxl pads"; brand-only keywords are dropped. For a new listing, researched keywords must fit the product (Haiku drops other products' keywords, owner 15 Dec 2026) and the main brand, sub-brand and product line each get their own keywords first ("pidilite …", "roff …", "roff cera clean …"). Code: `apps/api/src/portal/flipkart-keywords.service.ts`.
   - Temporary P&L (owner, 12 Dec 2026): on the **5th at 10 PM IST** the bot requests Reports Centre → Payment Reports → Profit and Loss Report for last month (wait rule; reloads once if the date range does not show), builds a TEMPORARY Flipkart P&L with the Stock/P&L rates and publishes it with a clear "temporary, final on the 20th" note (page + Excel). The final P&L on the 20th replaces it and is still reviewed by the manager. Code: `parsePlReportOrders`, `OrdersPlService.startProvisional`.
   - Daily Flipkart labels (owner, 12 Dec 2026): client turns on Labels → Daily Flipkart labels and picks a time, layout and whether to mark RTD (that toggle is the standing approval, recorded with who/when). At that time the bot accepts every order in To Accept, prints each order item's label once (To Pack), marks the labelled orders RTD only if turned on, checks To Dispatch, then crops with the saved layout. Waiting rule on every step. Orders showing "Missing Package Details" get 13 × 13 × 13 cm, 0.4 kg (owner, 15 Dec 2026; `LABEL_DEFAULT_PACKAGE`) and are then accepted; any Flipkart still refuses are left in To Accept with an alert. Before cropping the bot looks at To Pack again: orders that were "Under Processing" after Accept and reached To Pack later go through Print → RTD too (17 Dec 2026). Code: `apps/api/src/labels/label-auto.service.ts`.
   - Ticket texts (owner, 12 Dec 2026): Flipkart / Amazon ticket descriptions and replies end with "Regards, <client legal name>" and never with a "Seller account: ..." line (stripped in code).
   - Official integrations (SP-API / Ads API / Flipkart Seller API) use OAuth tokens, encrypted, and replace the portal automation as soon as approved.
   - Clients may also paste the keys of their **own** official API app on Seller accounts (owner, 10 Nov 2026): Amazon SP-API client identifier + secret + refresh token, Flipkart application ID + secret. Encrypted, write-only (never returned), tested at once; a passing test marks the account Connected. Code: `apps/api/src/connectors/marketplace-api.service.ts`. **Hidden from the client page (owner, 12 Nov 2026):** API route stays dormant; the AI browser (ops login) is the chosen path until further notice.
7. **P&L:** never show verified profit with missing costs. Mark it ESTIMATED or UNAVAILABLE.
8. **Labels:** never alter official marketplace labels. Thank-you notes are separate inserts.
9. **Naming:** customer-facing support is "Manager Chat Support".
10. Heavy jobs (labels, reports, syncs, monitoring) run in the worker, never inside HTTP requests.

## Status vocabularies (from the skills, mirrored in `schema.prisma`)
- Task (orchestrator): NEW · AWAITING_INFORMATION · AWAITING_CLIENT_APPROVAL · PLAN_VERIFICATION · QUEUED · IN_PROGRESS · BLOCKED · UNDER_MARKETPLACE_REVIEW · COMPLETED · PARTIALLY_COMPLETED · CANCELLED
- Priority (manager-chat-support): P1 30-min ack · P2 2 business hrs · P3 1 business day · P4 2 business days
- Listings: amazon-new-listings §15 / flipkart-new-listings §16
- Catalog mapping confidence: existing-catalog-mapping §7
- Promotions: promotional-management §10
- Stock severity: low-stock-alerts §7

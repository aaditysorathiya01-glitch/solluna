# SOLLUNA 2.0: handoff to a new chat (25 Dec 2026)

Read this first, then `CLAUDE.md` (all owner rules; it wins over this file), `docs/plans/FEATURE_GAPS.md` and `docs/plans/OPEN_DISCUSSIONS.md` §9-10.
**This repository is public.** Never write client data, client names, account IDs, emails, logins, keys or OTPs here. Private context is only in the new chat's first message.

## 1. Who does what now
| Chat | Work |
|---|---|
| **Main chat** (the new one this file is for) | Everything the owner asks: website, bots, labels, stock, returns and SPF, listings, tickets, manager, dashboard, bug fixes |
| **"SOLLUNA daily improvement (new chat, from 25 Dec)"** | The 7:47 AM run (one missing feature a day), Ads (ads check, ad plan, ads learning bot), Listing health |

Both push to `solluna-2.0-platform`: `git pull --rebase` before every commit, and never deploy a commit of the other chat without checking what it carries.

**Live now: `68fcc85`** (1 Jan 2027, 6:38 PM IST; listing file stock update, bulk stock on the dashboard, official domain, search engine pages, manager chat repaired: 23 strict tools made Claude refuse every message from about 1:25 to 6:15 PM). **Version 2.0 live since 1 Jan 2027, about 1:25 PM IST: `36a3259`** (owner's yes). Test settings removed from Render; 7 demo / automation logins closed (`passwordHash = 'closed'`, nothing deleted). Backup before it: `before-2-0-2027-01-01`, 71 tables, 4,962 rows, 128 MB encrypted with DATA_ENCRYPTION_KEY, in the free Render Postgres `solluna-backup` (**expires 31 Jan 2027**; no outside access). Restore: `chain/restore.ts` with `BACKUP_DATABASE_URL` and `RESTORE_DATABASE_URL`, run inside Render. Still to see on real Flipkart: 4 PM / 9 PM checks, labels and the 1 PM stock catch-up of 2 Jan. solluna.co.in is the official address since 1 Jan 2027, 6:15 PM IST (`APP_URL`, certificate, www and app redirect; `/api` stays on app.solluna.co.in for the ops mailbox).

## 2. State on 25 Dec 2026, about 10:45 AM IST
- **Live:** commit `6dce812` on https://solluna-preview.onrender.com (Render service `srv-dbmpd8mi0phs73cgfkog`, `solluna-preview`).
- **Pushed, not deployed:** `cd44ff8` (ad plan from a budget, minimum ₹300 a day) and `4501cba` (ads learning bot). They belong to the daily chat, which reported a bug (the bot hangs when the browser does not open) and has the fix outside GitHub. A deploy of the branch head carries both: agree with that chat's state first.
- solluna.co.in (GitHub Pages, `main`) is the old site and is not touched.

## 3. What is built and live
| Area | What it does | Code (`platform/apps/api/src`) |
|---|---|---|
| Client dashboard | First page after login: to-dos, labels, profit, orders, stock, claims. Plan: `docs/plans/CLIENT_DASHBOARD.md` | `home/`, web `components/Home.tsx` |
| Manager "Kabir Mehta" | One persona for every client, separate browser and memory each. Client chat + owner's private chat. Haiku only | `chat/manager-agent.service.ts`, `manager-prompt.ts` |
| Daily Flipkart labels | Accept → Print → RTD → crop → check, recheck 30 min later | `labels/label-auto.service.ts` |
| Stock | 1 PM orders out, 4 PM and 9 PM returns in, cancelled orders back, days left, recommended alert, budget purchase plan | `stock/` |
| Stock to 0 | "500ML 0 kar do" or the dashboard button sets every SKU of the item to 0 | `portal/flipkart-stock-zero.service.ts` |
| Almost out, still on sale | Red dashboard card + one chat message a day | `stock.service.ts` `almostOut`, stock-zero `levels` |
| Returns & SPF | Returns day by day, barcode scanner, camera, claim bot, result checks | `spf/`, web `Returns.tsx`, `BarcodeScanner.tsx`, `PhotoCamera.tsx` |
| Why returns | Items that come back most and why, last 30 days, from saved returns; manager tool `return_reasons` | `stock/return-insights.ts`, web `Returns.tsx` `WhyReturns` |
| Bot time | Admin → Bot time (super admin): measured cloud browser minutes per task and client, one row per browser opened (`BotSession`) from 25 Dec 2026. A new `openPage` call must name its task | `portal/bot-time.ts`, `PortalBotService.botTime` |
| Flipkart listings | New listing bot, mapping bot, brand approval, fast copies, keyword research | `portal/flipkart-listing*`, `-mapping`, `-brand-approval`, `-fast-listing`, `-keywords` |
| Tickets | Raise Flipkart tickets, read replies 10 AM / 6 PM, manager checks and replies | `portal/flipkart-ticket.service.ts` |
| Reports | Flipkart + Amazon P&L (final on the 20th, temporary Flipkart on the 5th at 10 PM), CA files, ads spend match | `reports/`, `portal/flipkart-ads.service.ts` |
| Daily checks | Profile check from 8 AM, listing health 7 PM, ads check 8 PM | `profileTick`, `portal/listing-health.service.ts`, ads check |
| Admin | Clients, plans, promo codes, task queue, inbox (client chat / private chat), tickets, OTP mailbox | web `Admin.tsx`, `Ops*.tsx` |

## 4. Tested on real Flipkart, and not yet
**Seen working:** daily labels (32 of 32 on 23 Dec, 15 of 15 on 24 Dec), stock and returns checks, SPF claims, ticket reply by the manager, one fast copy in 24 s, stock to 0 from the dashboard button (6 of 6 SKUs on 23 Dec, about 1 min each).
**Not proven yet:**
- Stock to 0 after the speed fix (`d5a21ea`; about 40-45 s per SKU is only an estimate), and from a chat message.
- The "almost out" chat message to a client.
- Label rules: 13×13×13 cm / 0.4 kg and Check Issues values on a real order; the third round of RTD again.
- A batch of fast copies. The only copy was **rejected as a duplicate**: never send same-product copies in bulk; use really different packs with their own photos, 1 first.
- Listing health on every client: it failed for one client on 24 Dec at 7 PM ("could not read the pages' answer") and worked for the other. Tell the daily chat, it owns that feature.
- Barcode scanner and camera on a real phone.

## 5. Pending
- **1 Jan 2027, 5:40 AM IST:** Neon opened after the monthly reset and the site runs again on the OLD version (`d5d6118`). The branch head is not deployed: waits for the owner's yes. No copy or backup until Supabase, Aiven and R2 are connected.
- **Go-live 1 January (Flipkart only):** `docs/plans/GO_LIVE_PLAN.md` (server steps in section 10), owner's steps in `docs/plans/OWNER_STEPS.md`; what is missing shows in Admin → Launch check. Six answers wait on the owner. Final address: solluna.co.in (owner, 29 Dec; plan section 11), DNS only with the owner's yes.
- **Amazon on hold (owner, 27 Dec 2026):** items 7 and every Amazon question (Payments: View too) wait until the owner takes Amazon up again. Flipkart only.
- **Stock after the outage (built 27 Dec, not live, not proven on real Flipkart):** the first 1 PM check after the site is back asks for the Orders report from 18 Dec on and takes out the orders shipped meanwhile. Check then: does the report have a `dispatched_date` column, which fulfilment names FBF orders carry, and does Flipkart accept a returns list from more than 5 days back.
- **Database chain (27 Dec 2026): built and tested locally, not live.** Waits for Neon to open and for the owner's Supabase, Aiven and R2 accounts (values in Render only). First start with it: check `[db] using NEON`, the full copies, Admin → Database, then the first 3 AM backup. The deploy after that also lets Neon sleep (`common/pace.ts`).
1. Dashboard card "In stock, but 0 on Flipkart" and the Flipkart stock fill (dashboard and chat): owner said yes on 25 Dec, built the same day. Still to prove on real Flipkart: how a row at 0 looks and opens.
2. (done with 1)
3. Offers and price change bot; needs the owner's page links and steps, and client approval each time.
4. Tickets: payment / ads tickets from the right Help Center page (owner to share the link). Built 25 Dec: the client's answer and files go on the ticket by the bot (not yet proven on a real ticket), "New reply" marker.
5. SPF "Awaiting your Response": only alerts today. Do not change SPF without the owner.
6. Seller account registration bot.
7. Amazon: stock, new listings, brand approval, case replies and final send (with the first real complaint), seller switching.
8. Settlement-based financial reports when the owner teaches them.
9. Client's legal name for ticket sign-offs on the second client: the owner said "abhi rehne do".
10. Before launch: OPEN_DISCUSSIONS §9 (item 1, permissions per plan: Amazon part built 27 Dec, see §8).
Owner decisions open in the daily chat: ROI cut-off, approval rule for launching campaigns, client messages for listing / ad flags, competitor monitoring on public pages.

## 6. Routines
| Routine | When (IST) | Where |
|---|---|---|
| SOLLUNA daily manager improvement | 7:47 AM daily | daily chat (being moved by that chat) |
| Ads learning bot follow-up | once, 25 Dec 2:30 PM | daily chat |
| SOLLUNA daily 10 AM report to owner | 10:00 AM daily | moved to the main chat on 25 Dec (it failed every day in the old one) |
Inside the platform (no routine needed): 8 AM profile check · 10 AM + 6 PM tickets, QC, SPF · client's label time (11:00) and 30 min later · 1 / 4 / 9 PM stock · 7 PM listing health · 8 PM ads and offers check (a missed one is made up later: `portal/daily-check.ts`) · 5th CA files and 10 PM temporary P&L · 20th final P&L.
Routines named ROCD, Affiliate, Story or Link page are other projects: never touch them.

## 7. Owner's standing instructions (besides CLAUDE.md)
**Talking:** simple Hinglish, short, decision first. Say what was tested and what was not. Answer "kitna time laga" with measured times.
**Working:**
- Try yourself first; ask only when stuck or when the decision is the owner's.
- Every skill the owner teaches goes to **all** managers, new ones included.
- "Discuss karo" means plan first, build after the yes.
- Do not waste tokens or bot minutes on repeated tests.
- Keep the site's look; do not change the theme.
- Clients never see the word AI ("AI nahi likhana hai kahi pe bhi"), bot errors, costs or owner alerts.
- Ticket updates go to Notifications → Tickets, not to the client chat. Ticket callback number: `TICKET_CALLBACK_NUMBER`.
- Flipkart first, then Amazon.
**Never:**
- Ask clients for marketplace passwords or OTPs; put keys, passwords or OTPs in chat, code or this repo.
- Open bank, payout, settlement, wallet, loan or user-settings pages (exceptions only in CLAUDE.md).
- Click Delete, solve a captcha, or hammer a failed login.
- Change prices, offers, ad budgets or listings without the approval CLAUDE.md asks for.
- Write as the owner in the private chat, or commit client data.
- Touch `main`, DNS or the live website unless asked.

## 8. How to ship
1. `git pull --rebase origin solluna-2.0-platform`, change, then in `platform`: `npm install` and `npx prisma generate` (in `apps/api`) on a fresh machine.
2. Checks: `npx tsc --noEmit -p .` in `apps/api` and `apps/web`; `npm run verify:skills` in `platform`.
3. Commit and push. Pushes do not deploy by themselves.
4. Deploy: `POST https://api.render.com/v1/services/srv-dbmpd8mi0phs73cgfkog/deploys` with `{"commitId":"<sha>"}` and `Authorization: Bearer x` (the environment's proxy adds the real key), then poll `/deploys/<id>` until `live` (about 2-3 min). Migrations run at start.
5. **A deploy restarts the server and stops running bots.** Avoid (IST) 7:45-9:15 AM, 10 AM, 10:55-11:45 AM, 1 PM, 4 PM, 6 PM, 7 PM, 8 PM, 9 PM, and look at Admin → Portal bot first.
6. Test helper: `platform/deploy/render/probe.mjs` (read-only steps on Seller Hub, staff API). It needs a staff login kept outside the repo; use one only when the owner has said yes to it in that chat.

## 9. Flipkart facts learned the hard way
- My Listings data: `/napi/listing/listingsDataForStates` (pages can shift, read until the count is complete) and `/napi/listing/listingsStockCount` (leaves out random listings; ask again for those only).
- Update Stock answers "Value updated successfully"; the table keeps the old number, so confirm with the counts.
- After "marked RTD", orders can fall back to Pending RTD; after Accept they can stay "Under Processing" for a long time.
- A reused browser does not reload a page with the same address: go to `about:blank` first.
- Returns reach "Handed Over" hours late, so the last 5 days are read each time.
- Listing file (proven 1 Jan 2027, 53 SKUs in about 4 minutes): column "Your Stock Count" is empty at 0 ("System Stock count" is another column); Uploads → Upload Listing File → the file becomes a "Draft" → `button[data-testid="Upload"]` → `POST /napi/listing/uploadStockFile` answers a feedId; the counts showed the new stock within a minute.
- One Flipkart answer can be empty at login: resend the OTP once, do not start again and again.


## 10. Working rule (owner, 25 Dec 2026)
Work goes on without stopping: when one job is done, take the next pending one. Do not ask about everything; tell the owner only when they are really needed or the work is stuck.

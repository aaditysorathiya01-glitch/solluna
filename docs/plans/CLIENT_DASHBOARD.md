# Client dashboard (owner request, 23 Dec 2026)

After login a client lands on **Dashboard**; **Manager Chat** is the next tab. It answers three questions in this order:
**1. Do I have to do anything? 2. Is today's work running? 3. Is my business earning?**
Everything is read from data SOLLUNA already keeps. Opening the page never starts a bot or opens a marketplace.

## Shown
| # | Block | What | Source | When there is no data |
|---|---|---|---|---|
| 0 | Almost out, still on sale | Items with 2 days of stock or less that Flipkart still sells, with "Set to 0 on Flipkart" and "New stock is coming" | StockItem (fkUnits saved at 1, 4 and 9 PM) | Left out |
| 0b | In stock, but 0 on Flipkart | Items with units in hand whose active SKUs are all 0 on Flipkart, with "Yes, update Flipkart" and "Keep at 0" (owner, 25 Dec 2026) | StockItem (fkUnits, fkListed saved at 1, 4 and 9 PM) | Left out |
| 1 | Needs you | Approvals, listing questions, SPF claims that could not be sent, low stock, missing purchase prices, account access, plan ending. Each opens the right tab | existing tables | "Nothing needs you right now" |
| 2 | Today's labels | Accepted, labels made, ready to dispatch, or the time it runs | LabelAutoRun | How to turn daily labels on |
| 3 | Sale, payout and profit | Latest published month, change against the month before, last 6 months of profit | published OrdersPl only | When the first report comes |
| 4 | Orders and returns | Last 14 days | StockMove | Asks for the opening stock |
| 5 | Stock | Low items, stock value | StockItem, rates | Asks for the opening stock |
| 6 | SPF, tickets, listings | Money recovered and claims in progress, open tickets, listings with a problem | SpfClaim, tickets, listing health | Zero, or "first check at 7 PM" |
| 7 | Manager and latest updates | Manager's last message, the 5 newest notifications | chat, Notification | Short line |

## Not shown
- Unpublished profit, or profit presented as final when a purchase price is missing or the month is temporary (marked Estimated / Temporary).
- Bot errors, screenshots, AI cost, private owner chat, or alerts meant for SOLLUNA. The client sees "delayed, our team is on it".
- Bank, payout account or wallet pages.
- Live ads or today's Amazon sales: SOLLUNA does not hold that data, so there is no empty box for it.
- Scores or ratings we cannot explain.

## Rules
- One request, `GET /home` (client) and `GET /ops/clients/:orgId/home` (staff see the same page in Clients → Dashboard), scoped by organizationId.
- Blocks outside the client's plan are left out.
- Phone order: Needs you, labels, money, orders, stock, claims, manager, updates.
- Profit is compared with the month before only when both are final and cover the same marketplaces.

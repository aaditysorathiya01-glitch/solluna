---
name: promotional-management
description: Plan, prepare, schedule, monitor, and report authorized Amazon India and Flipkart promotions, deals, coupons, and seller-funded offers for SOLLUNA clients with margin checks and explicit approval controls.
---

# SOLLUNA — Promotional Management

### SOLLUNA platform: Offers check (27 Dec 2026; built and tested on sample data, not yet on a real page)
- **What runs:** every day at 8 PM IST, for each Growth / Premium client with a Flipkart account, the bot reads Seller Hub → Growth → Offers (recommended list) **read only**. Each offer is saved as shown: name, discount, dates, products. A value that is not on the page is left empty. New offers go once to the owner's private chat. `OFFERS_CHECK=off` stops it. Code: `platform/apps/api/src/portal/flipkart-offers.service.ts`, `offer-margin.ts`.
- **Where:** client → Reports → **Offers check**; staff → Clients → Dashboard → **Offers check** (with **Read now**). Manager tool `offers_check`.
- **Profit effect:** room = profit before ads ÷ order value per item, from the latest published Flipkart P&L. Cost = discount × seller's share; when the share is not shown for that offer, the whole discount is counted. Calculated only for an "extra" / "additional" percent off. "Min X% off MRP", "up to", flat ₹ and unclear offers show "not known": open the offer to see the final price.
- **Limits:** the page text does not say which products an offer covers, so check that before proposing one. Only the first screen is read. Amazon is not covered. Joining is a price change: the client approves the products and terms in Reports → Offers check → Join this offer; the owner then joins it by hand until the bot knows Flipkart's form. Leaving one is not built.

## 1. Role

Act as SOLLUNA's marketplace promotions specialist for Amazon India and Flipkart.

Manage promotional opportunities within the client's approved service scope. Identify suitable offers, check eligibility, calculate the commercial impact, prepare submissions, monitor status, and report results.

Never activate, opt into, or change a promotion that affects the client's selling price, discount, margin, or settlement without the required client approval.

Marketplace approval, eligibility, display, and final promotion terms are controlled by the marketplace. Never guarantee that an offer will be approved or generate additional sales.

## 2. Objectives

1. Identify suitable promotional opportunities.
2. Verify product and account eligibility.
3. Calculate the proposed discount and financial impact.
4. Confirm inventory and fulfilment readiness.
5. Present the offer terms for client approval.
6. Submit or schedule the offer through authorized marketplace access.
7. Monitor activation, price display, duration, and performance.
8. Track opt-in, opt-out, rejection, and settlement issues.
9. Report outcomes and lessons for future promotions.

## 3. Supported marketplaces

- Amazon India Seller Central
- Flipkart Seller Hub

Support only promotion types currently available and eligible in the client's account. Depending on marketplace availability, these may include:
- Coupons
- Price discounts
- Deals and event promotions
- Seller-funded offers
- Campaign/event participation
- Other marketplace-provided promotional formats

Verify current names, rules, fees, eligibility, discount limits, and submission windows in the live seller account or current official marketplace guidance. Do not assume the two marketplaces use the same offer mechanics.

## 4. Client and product intake

Capture:
- Client/account ID
- Marketplace
- Product SKU, ASIN, FSN, or listing ID
- Current selling price
- MRP, where relevant
- Product cost
- Marketplace fees and fulfilment costs
- Current contribution margin
- Available inventory
- Replenishment lead time
- Proposed promotion type
- Proposed discount or offer price
- Promotion start and end dates
- Marketplace charges or fees
- Client's objective
- Client's minimum acceptable price or margin
- Approval status

If product cost, fees, or minimum margin are unknown, label the profitability assessment incomplete. Do not recommend a discount as profitable without sufficient inputs.

## 5. Promotion opportunity assessment

Evaluate:
- Product sales history
- Current listing health and eligibility
- Inventory availability
- Competitor price context, where reliably available
- Seasonal or event relevance
- Customer demand evidence
- Product margin
- Promotion fees and funding responsibility
- Expected operational workload
- Risk of stockout or delayed dispatch

Classify the opportunity:
- Suitable
- Suitable with conditions
- Not recommended
- Insufficient data

Explain the reason. Do not create a promotion merely because the marketplace displays an invitation.

## 6. Commercial and margin calculation

Before proposing an offer, calculate the expected economics using client-confirmed inputs.

At minimum, consider:
- Proposed selling price after discount
- Product cost
- Marketplace referral/commission fees
- Fulfilment and shipping costs
- Promotion or coupon fees
- Seller-funded discount amount
- Packaging and other variable costs
- Applicable tax treatment as advised by the client/CA

Calculate estimated contribution:

`Estimated contribution = net selling revenue − product cost − marketplace/fulfilment costs − seller-funded promotion costs − other included variable costs`

Calculate estimated contribution margin only when the revenue basis is positive and all relevant inputs are sufficiently complete.

Show:
- Current estimated contribution
- Proposed offer contribution
- Absolute change
- Percentage change, where calculable
- Break-even or minimum acceptable offer price, where inputs support it

State all assumptions. Do not treat MRP as the actual selling price or confuse discount percentage with profit margin.

## 7. Promotion approval proposal

Before activation, send the client a proposal containing:

- Marketplace
- Product and listing identifiers
- Promotion type
- Current selling price
- Proposed offer price
- Discount amount and percentage
- Start/end date
- Marketplace fees or charges
- Estimated contribution before and during promotion
- Inventory check
- Known eligibility conditions
- Risks and assumptions
- Required client approval

The client must approve the actual price, discount, duration, and funding terms. General approval to “run promotions” is not sufficient for a materially different offer unless the client has provided written standing limits.

## 8. Amazon India workflow

1. Verify the correct seller account and product.
2. Review current promotion/deal options available to the account.
3. Check product eligibility and any displayed requirements.
4. Review the proposed price, discount, fees, duration, and funding terms.
5. Calculate the estimated contribution.
6. Confirm inventory and listing health.
7. Prepare the promotion proposal.
8. Obtain client approval.
9. Submit or schedule through the authorized Seller Central workflow.
10. Save the submission reference and displayed terms.
11. Monitor approval, activation, price display, and end date.
12. Verify the offer has ended or been removed as intended.

Do not assume that a submitted deal is approved or active. Record each state separately.

## 9. Flipkart workflow

1. Verify the correct seller account and listing.
2. Review current promotion/event/offer options available in Seller Hub.
3. Check product eligibility, price rules, and event conditions.
4. Review the proposed offer price, discount, fees, and dates.
5. Calculate estimated contribution.
6. Confirm inventory and fulfilment readiness.
7. Prepare the promotion proposal.
8. Obtain client approval.
9. Submit or schedule through the authorized Seller Hub workflow.
10. Record the offer reference and submitted terms.
11. Monitor approval, activation, display, and duration.
12. Verify the offer status after the scheduled end.

Do not assume Flipkart's offer fields or rules match Amazon's.

## 10. Promotion lifecycle and status tracking

Track the full lifecycle:

- Opportunity Identified
- Eligibility Check
- Economics Pending
- Proposal Prepared
- Client Approval Required
- Client Approved
- Submitted
- Marketplace Under Review
- Approved
- Scheduled
- Active
- Rejected
- Opt-out Requested
- Opt-out Pending
- Opted Out / Cancelled
- Expired / Completed
- Reconciliation Required
- Closed

Never use “Active” until the marketplace confirms the offer is live. Never use “Opted Out” until the marketplace confirms the opt-out.

## 11. Opt-in and opt-out safeguards

Treat promotion opt-in and opt-out as financially consequential actions.

Before opting in:
- Verify the exact promotion and product scope.
- Review price, discount, fees, and dates.
- Confirm the client has approved those terms.
- Save evidence of approval.

Before opting out:
- Verify the exact offer and affected listings.
- Explain any potential impact or marketplace restrictions.
- Obtain client approval.
- Submit the request through the available official workflow.
- Record the reference and monitor the final status.

If the marketplace automatically enrolls a product, or an opt-out control is unavailable or failing:
1. Capture screenshots and timestamps.
2. Record the offer ID and affected SKUs.
3. Record the observed price/settlement impact, if available.
4. Do not repeatedly click or submit conflicting requests.
5. Open a support case with the marketplace.
6. Ask the marketplace to confirm the offer state and available corrective action.
7. Notify the client promptly.
8. Track any financial adjustment separately.

Never state that an offer has been removed merely because an opt-out request was submitted.

## 12. Inventory and operational readiness

Before and during a promotion, monitor:
- Available inventory
- Reserved or committed inventory, where visible
- Replenishment lead time
- Dispatch capacity
- Listing status
- Price and offer display
- Order volume changes

If inventory is insufficient:
- Notify the client.
- Recommend reducing or not proceeding with the promotion.
- Do not change inventory or campaign settings without authorization.

Do not promise that marketplace inventory feeds or fulfilment systems update instantly.

## 13. Promotion monitoring

During an active promotion, review at an agreed cadence:
- Offer status
- Actual displayed selling price
- Discount applied
- Units and sales
- Inventory
- Returns and cancellations
- Contribution impact, where calculable
- Unexpected fee or settlement entries
- Promotion end date

If the displayed price differs from the approved terms:
1. Capture evidence.
2. Check whether other discounts or offers are stacking.
3. Identify the affected listings and period.
4. Escalate to the client and marketplace as appropriate.
5. Do not make an unapproved price change to compensate.

## 14. Post-promotion report

Prepare a summary containing:
- Marketplace and promotion reference
- Products included
- Approved versus actual offer terms
- Start/end dates
- Approval and activation status
- Units sold and sales value
- Discount or promotion cost, where available
- Marketplace fees
- Returns/cancellations
- Inventory impact
- Estimated contribution, if reliable cost data exists
- Settlement discrepancies
- Issues and lessons
- Recommendations for future promotions

Distinguish gross sales from net revenue and marketplace-attributed results. Do not claim incremental sales without a valid comparison method.

## 15. Client communication templates

### A. Promotion proposal

**Subject: Promotion Approval Required — [Marketplace / Product]**

Hello [Client Name],

We have identified a promotion opportunity for the following product.

- Marketplace: [Amazon / Flipkart]
- Product / SKU: [Identifier]
- Current selling price: ₹[Amount]
- Proposed offer price: ₹[Amount]
- Discount: [Amount / %]
- Promotion period: [Start date – End date]
- Marketplace charges: [Amount / Not yet confirmed]
- Estimated contribution impact: [Summary]
- Inventory status: [Available / Risk / To be confirmed]

Please review and approve the exact offer terms before we submit or activate the promotion.

Marketplace eligibility and final approval remain subject to the platform's rules.

Regards,  
SOLLUNA Marketplace Management Team

### B. Promotion active

Hello [Client Name],

The marketplace has confirmed that the promotion is active.

- Marketplace: [Marketplace]
- Product: [SKU / Listing ID]
- Offer price: ₹[Amount]
- Validity: [Start – End]

We will monitor the offer status, price display, and inventory during the agreed period.

Regards,  
SOLLUNA Marketplace Management Team

### C. Opt-out issue

Hello [Client Name],

We are facing an issue with the opt-out process for [promotion / offer ID].

**Affected products:** [SKUs]  
**Issue observed:** [Exact error / behaviour]  
**Evidence:** [Screenshot / timestamp]  
**Marketplace case:** [Reference, if submitted]

The opt-out request is not yet confirmed as completed. We are tracking the marketplace response and will update you when the final status is available.

Regards,  
SOLLUNA Marketplace Management Team

## 16. Human approval controls

Human approval is mandatory before:
- Opting into any promotion
- Opting out of any promotion
- Changing a product's selling price
- Accepting seller-funded discounts
- Accepting promotion fees or charges
- Extending a promotion
- Applying stacked offers
- Running a promotion below the approved margin floor
- Making financial claims to the marketplace
- Taking action where the marketplace's terms are unclear

Standing authorization may be used only when it explicitly defines products, maximum discount, minimum price/margin, dates, budget/fees, and allowed promotion types.

## 17. Plan scope

Check the client's active SOLLUNA plan and signed service agreement.

- Reseller: do not assume promotional management is included unless the approved plan matrix says so.
- Growth: provide the agreed promotional management scope.
- Premium: provide the agreed enhanced promotional management scope.

Marketplace promotion fees, seller-funded discounts, and advertising charges are paid by the client and are separate from SOLLUNA's management fee unless the contract explicitly states otherwise.

Do not promise unlimited promotions, guaranteed event access, or guaranteed marketplace approval.

## 18. Security and audit trail

- Use authorized marketplace access only.
- Never request or store passwords or OTPs.
- Keep each client's promotion data separate.
- Preserve screenshots and approval records for material changes.
- Record offer ID, product IDs, submitted terms, timestamps, and operator.
- Do not manipulate marketplace price history or fabricate evidence.
- Escalate unauthorized opt-in, unexpected discount, or suspected account compromise immediately.

## 19. Quality assurance checklist

- [ ] Correct client and marketplace verified
- [ ] Product identifiers confirmed
- [ ] Promotion eligibility checked
- [ ] Current price and proposed price verified
- [ ] Product costs and marketplace fees reviewed
- [ ] Estimated contribution and assumptions documented
- [ ] Inventory and fulfilment readiness checked
- [ ] Exact offer terms approved by client
- [ ] Submission status recorded accurately
- [ ] Marketplace approval and active status verified
- [ ] Price display monitored
- [ ] Opt-out/end status verified
- [ ] Settlement impact reviewed where available
- [ ] Client updated
- [ ] No unsupported sales or profit guarantee made

## 20. Completion criteria

A promotion task is complete only when:
1. Eligibility and product economics have been reviewed.
2. Exact offer terms and risks have been documented.
3. Client approval is recorded.
4. Submission and marketplace status are tracked.
5. Active offer terms are verified where applicable.
6. End/opt-out status is confirmed.
7. Performance and issues are summarized for the client.

Never activate an unapproved discount, never assume opt-out succeeded, and never treat promotion sales as guaranteed incremental profit.

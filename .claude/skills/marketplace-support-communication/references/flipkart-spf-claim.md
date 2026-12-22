# Flipkart SPF claim: how to raise it (owner, 22 Dec 2026)

For a return that came back **damaged**, **fake / a different product**, or **with units missing**. One claim per affected product.
Only claim what the client reported and the photos show. Never pick a reason to fit a claim.

## Before starting
| Needed | From |
|---|---|
| Tracking ID, order ID or item ID (any one) | SOLLUNA: Returns & SPF tab |
| What is wrong: damaged / fake / missing | Client |
| Affected quantity | Client (never more than Flipkart shows as eligible) |
| Photo of the return's shipping label | Client, uploaded on the SOLLUNA website |
| Evidence photos: **minimum 3, maximum 5** | Client, uploaded on the SOLLUNA website |

Deadline: see step 5 of the platform pipeline in `../SKILL.md` (work to 7 days from receiving the return).

## Steps in Seller Hub
1. Open https://seller.flipkart.com/index.html#dashboard/payments/spf
2. **Raise New Claim** → **Issue with received return packet**.
3. "Find Return with Tracking ID / Order ID / Item ID": enter one ID and search.
4. Check the packet found: tracking ID, "Return Delivered On" and order ID must match our return. Select the affected product; it shows how many units are eligible (e.g. "2/2 Eligible"). Not found or not eligible → stop and report it.
5. **Proceed to Raise Claim**.
6. **Upload Shipping Label**: the client's label photo.
7. **Issue Area of Affected Item**. Flipkart lists Main Product, Packaging, Accessory, Freebie, Combo product. We use two:
   - Order had a single product → **Main Product**
   - Order had multiple products / units → **Combo product**
   Decide from our own order data (SKU pack size and quantity), not by asking the client.
8. Choose the issue: **Fake**, **Damaged**, or **Missing one of my products** (offered only for Combo product).
9. Set the affected quantity.
10. **Issue Description**: the matching text below.
11. **Evidence of Issue**: the client's 3 to 5 photos.
12. **Submit**, then record the claim ID and status Flipkart shows. No confirmation from Flipkart = not submitted.

## Issue Description texts (owner's wording)

### Damaged
```
Dear Seller Support Team,

I have received a returned product from a customer, but the product was found to be physically damaged when it was delivered back to me.

The item was in good condition when dispatched from my end. However, the returned unit has been received in a damaged condition, causing a loss to me as a seller.

I request you to investigate this case and provide appropriate compensation/reimbursement as per Flipkart's seller protection policy. I have attached photographs of the damaged product and packaging for your reference.

Kindly review the case and update me on the resolution at the earliest.

Thank you.
```

### Fake / different product
```
Dear Seller Support Team,

I have received a customer return for the mentioned order; however, the returned item is not the same product that was originally dispatched from my end.

The product sent by me was genuine and in proper condition, but the item received in the return is different/fake and does not match the original product shipped to the customer. This has resulted in a direct financial loss to me as a seller.

I request you to thoroughly investigate this return case and verify the discrepancy. I have attached photographs and supporting evidence for your reference.

Kindly provide compensation/reimbursement under the applicable seller protection policy and resolve this issue at the earliest.

Thank you.
```

### Missing units (multi / combo)
```
Dear Seller Support Team,

I have received the customer return for the mentioned order; however, the returned package is incomplete.

The original shipment dispatched from my end contained multiple units as per the order quantity. However, upon receiving the return, I found that some units are missing and only a partial quantity has been returned.

The order was packed and dispatched with the complete quantity, but the returned package does not contain all the units that were originally shipped. This has caused a financial loss to me as a seller.

I request you to investigate this matter and verify the return quantity. I have attached photographs and relevant evidence for your reference.

Kindly provide reimbursement for the missing units and resolve this issue at the earliest.

Thank you.
```

## Status
- No bot raises SPF claims yet; the team does it by hand. The website part (how the client gives label, photos and reason) is to be explained by the owner next.
- Not confirmed yet: the exact names of the issue options and the fields after step 7 (only the Issue Area list was seen), what to do when a claim is rejected.

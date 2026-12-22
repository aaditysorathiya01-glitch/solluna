/** Flipkart SPF claim wording and options (owner, 22 Dec 2026; option names read from Seller Hub the same day). */
export type SpfIssue = 'FAKE' | 'DAMAGED' | 'MISSING' | 'OTHER';
export const OTHER_TYPES = [
  'I received a wrong product',
  'I received a used product',
  'Product returned was seal broken',
  'Product was missing from the received return',
  'One of the components was missing from product',
  'I received the return product with missing Tag',
  'Product returned is not working (applicable only for electronic devices)',
] as const;

export const SPF_TEXT: Record<Exclude<SpfIssue, 'OTHER'>, string> = {
  DAMAGED: `Dear Seller Support Team,

I have received a returned product from a customer, but the product was found to be physically damaged when it was delivered back to me.

The item was in good condition when dispatched from my end. However, the returned unit has been received in a damaged condition, causing a loss to me as a seller.

I request you to investigate this case and provide appropriate compensation/reimbursement as per Flipkart's seller protection policy. I have attached photographs of the damaged product and packaging for your reference.

Kindly review the case and update me on the resolution at the earliest.

Thank you.`,
  FAKE: `Dear Seller Support Team,

I have received a customer return for the mentioned order; however, the returned item is not the same product that was originally dispatched from my end.

The product sent by me was genuine and in proper condition, but the item received in the return is different/fake and does not match the original product shipped to the customer. This has resulted in a direct financial loss to me as a seller.

I request you to thoroughly investigate this return case and verify the discrepancy. I have attached photographs and supporting evidence for your reference.

Kindly provide compensation/reimbursement under the applicable seller protection policy and resolve this issue at the earliest.

Thank you.`,
  MISSING: `Dear Seller Support Team,

I have received the customer return for the mentioned order; however, the returned package is incomplete.

The original shipment dispatched from my end contained multiple units as per the order quantity. However, upon receiving the return, I found that some units are missing and only a partial quantity has been returned.

The order was packed and dispatched with the complete quantity, but the returned package does not contain all the units that were originally shipped. This has caused a financial loss to me as a seller.

I request you to investigate this matter and verify the return quantity. I have attached photographs and relevant evidence for your reference.

Kindly provide reimbursement for the missing units and resolve this issue at the earliest.

Thank you.`,
};

const MAX_DESCRIPTION = 1000;

export interface ClaimFacts { issue: SpfIssue; otherType?: string | null; note?: string | null; pieces: number; units: number; packQty: number }

/** More than one piece in the return = Combo product, one piece = Main Product (owner). OTHER types exist under Main Product only. */
export function claimChoices(c: ClaimFacts, eligible: number): { area: string; type: string; qty: number; text: string } {
  const combo = c.units > 1 && c.issue !== 'OTHER';
  const many = c.pieces > 1;
  const type = c.issue === 'OTHER' ? String(c.otherType ?? '')
    : !combo ? { FAKE: 'I received a fake Product', DAMAGED: 'I received a damaged product', MISSING: '' }[c.issue]
      : { FAKE: many ? 'More than one products from combo were fake' : 'I received a fake product',
        DAMAGED: many ? 'More than one products from combo were damaged' : 'One of my products from combo was damage',
        MISSING: many ? 'More than one products from combo were missing' : 'One of the products from combo was missing' }[c.issue];
  if (!type) throw new Error('"Something is missing" needs an order with more than one piece');
  const own = (c.note ?? '').trim();
  const write = (own: string) => c.issue === 'OTHER'
    ? `Dear Seller Support Team,\n\nI have received a return for the mentioned order with this issue: ${type}.\n\n${own ? `${own}\n\n` : ''}I request you to investigate this case and provide appropriate compensation/reimbursement as per Flipkart's seller protection policy. I have attached photographs for your reference.\n\nThank you.`
    : own ? SPF_TEXT[c.issue].replace(/\n\nThank you\.$/, () => `\n\nDetails: ${own}\n\nThank you.`) : SPF_TEXT[c.issue];
  // Flipkart takes 1000 characters: only the client's own note is ever shortened.
  const over = write(own).length - MAX_DESCRIPTION;
  const text = write(over > 0 ? own.slice(0, Math.max(0, own.length - over)).trim() : own);
  // Flipkart counts order quantity, the client counts pieces (a "X 3" pack is quantity 1 with 3 pieces).
  const qty = Math.max(1, Math.min(eligible, Math.ceil(c.pieces / Math.max(1, c.packQty))));
  return { area: combo ? 'Combo product' : 'Main Product', type, qty, text };
}

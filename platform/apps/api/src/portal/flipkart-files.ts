/** Flipkart Reports Centre files for one month (pure; shared by the portal bot and the profit report). */
export type Kind = 'ORDERS' | 'SETTLEMENT' | 'GSTR' | 'SALES' | 'TDS' | 'PNL';
/** PNL: Flipkart's own Profit and Loss Report for the temporary P&L on the 5th (owner, 12 Dec 2026). */
/** STOCK: orders shipped while the stock check was off (`period` = the last check's time). */
export type Purpose = 'PL' | 'CA' | 'OWNER' | 'PNL' | 'STOCK';
export interface FileSpec { kind: Kind; from: string; to: string; requestedAt?: string; documentId?: string }

export function filesFor(period: string, purpose: Purpose = 'PL'): FileSpec[] {
  const y = Number(period.slice(0, 4)), m = Number(period.slice(5, 7));
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  if (purpose === 'PNL') return [{ kind: 'PNL', from: `${period}-01`, to: last }];
  if (purpose === 'CA') return (['GSTR', 'SALES', 'TDS'] as Kind[]).map((kind) => ({ kind, from: `${period}-01`, to: last }));
  return [
    { kind: 'ORDERS', from: `${period}-01`, to: last },
    { kind: 'SETTLEMENT', from: `${period}-01`, to: last },
    { kind: 'SETTLEMENT', from: `${next}-01`, to: `${next}-20` },
  ];
}

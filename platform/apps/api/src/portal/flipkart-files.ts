/** Flipkart Reports Centre files for one month (pure; shared by the portal bot and the profit report). */
export type Kind = 'ORDERS' | 'SETTLEMENT' | 'GSTR' | 'SALES' | 'TDS';
export type Purpose = 'PL' | 'CA' | 'OWNER';
export interface FileSpec { kind: Kind; from: string; to: string; requestedAt?: string; documentId?: string }

export function filesFor(period: string, purpose: Purpose = 'PL'): FileSpec[] {
  const y = Number(period.slice(0, 4)), m = Number(period.slice(5, 7));
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  if (purpose === 'CA') return (['GSTR', 'SALES', 'TDS'] as Kind[]).map((kind) => ({ kind, from: `${period}-01`, to: last }));
  return [
    { kind: 'ORDERS', from: `${period}-01`, to: last },
    { kind: 'SETTLEMENT', from: `${period}-01`, to: last },
    { kind: 'SETTLEMENT', from: `${next}-01`, to: `${next}-20` },
  ];
}

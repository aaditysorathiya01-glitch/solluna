import type { FeatureKey } from './features';

/**
 * Least-privilege access per plan (owner, 23 Nov 2026: "zarurat wali hi lenge, tier wise").
 * Each row is asked for only when the client's plan has one of its services, so an admin's change to PlanFeature changes
 * the list too. Never ask for bank, payout, settlement or user settings here.
 *
 * Area names: Inventory, Products and Orders are as Amazon shows them (seen with the first client). The others are
 * described in plain words, because the exact names on Amazon India's page have not been seen yet.
 * Flipkart gives one role per user, so there is no list for it (OPEN_DISCUSSIONS §8).
 */
export type AccessLevel = 'View' | 'View & Edit';
export interface AccessRow { area: string; level: AccessLevel; why: string }
interface AccessRule { area: string; why: string; edit: FeatureKey[]; view?: FeatureKey[] }

export const AMAZON_ACCESS: AccessRule[] = [
  { area: 'Inventory (Manage Inventory/Add a Product)', why: 'to add and map your listings', edit: ['CATALOG_MAPPING', 'NEW_LISTING_AMAZON'] },
  { area: 'Products (View Products)', why: 'to find your products in the Amazon catalog', edit: ['CATALOG_MAPPING', 'NEW_LISTING_AMAZON'] },
  { area: 'Orders', why: 'for shipping labels and order reports', edit: ['SHIPPING_LABEL_GENERATION', 'DAILY_LABEL_PROCESSING'], view: ['MONTHLY_PL_REPORT', 'MONTHLY_PERFORMANCE_REPORT'] },
  { area: 'Reports (business and tax reports)', why: 'for your monthly reports and CA files', edit: [], view: ['MONTHLY_PERFORMANCE_REPORT', 'CA_DOCUMENTATION'] },
  { area: 'Help and case log', why: 'to raise and follow Amazon cases for you', edit: ['MARKETPLACE_SUPPORT'] },
  { area: 'Advertising (Campaign Manager)', why: 'to manage ads within the budget you approve', edit: ['ADS_MANAGEMENT'] },
  { area: 'Promotions, deals and coupons', why: 'to set up the offers you approve', edit: ['PROMOTIONAL_MANAGEMENT'] },
  { area: 'Pricing', why: 'to watch prices; changes only after your approval', edit: [], view: ['COMPETITOR_PRICE_MONITORING', 'PROFITABILITY_PRICING'] },
  { area: 'Brand Analytics (only if you have it)', why: 'for product and competitor research', edit: [], view: ['PRODUCT_RESEARCH', 'COMPETITOR_STRATEGY'] },
];

export function amazonAccess(has: (key: FeatureKey) => boolean): AccessRow[] {
  return AMAZON_ACCESS.flatMap(({ area, why, edit, view }): AccessRow[] => {
    if (edit.some(has)) return [{ area, why, level: 'View & Edit' }];
    return (view ?? []).some(has) ? [{ area, why, level: 'View' }] : [];
  });
}

/** Amazon's own words when SOLLUNA's user may not open a page. */
export const accessDenied = (text: string) => /\baccess required\b|(do not|don.t) have the right permissions/i.test(text);

/**
 * Flipkart Seller Hub page map (read from the left menu of Seller Hub, 14 Dec 2026), known to every manager.
 * `open: false` pages are never opened by the bot (payments, bank, wallet, loans, user settings); the manager only knows where they are.
 */
const B = 'https://seller.flipkart.com/index.html#dashboard/';
export interface FkPage { key: string; menu: string; name: string; url: string; what: string; open: boolean }

export const FLIPKART_PAGES: FkPage[] = [
  { key: 'home', menu: 'Home', name: 'Home', url: `${B}home-page`, what: 'dashboard summary, alerts, account health tasks', open: true },
  // Listings
  { key: 'listings', menu: 'Listings', name: 'My Listings', url: `${B}listings-management?listingState=ACTIVE`, what: 'active / inactive / blocked listings, price, stock, listing file download', open: true },
  { key: 'add_listings', menu: 'Listings', name: 'Add New Listings', url: `${B}listingsInProgress`, what: 'single and bulk new listings, listings in progress, brand / vertical approval start', open: true },
  { key: 'approvals', menu: 'Listings', name: 'Track Approval Requests', url: `${B}listings/trackApprovalRequestsV2?requestState=ALL`, what: 'brand and category approval requests and their status', open: true },
  { key: 'selection_insights', menu: 'Listings', name: 'Selection Insights', url: `${B}selectionInsights?section=all_recommendation`, what: 'products Flipkart suggests adding', open: true },
  { key: 'shopsy_promise', menu: 'Listings', name: 'Shopsy Promise', url: `${B}shopsy-promise`, what: 'Shopsy delivery promise programme', open: true },
  // Inventory
  { key: 'inventory', menu: 'Inventory', name: 'Inventory Health', url: `${B}unifiedInventoryNew`, what: 'stock per listing, out of stock, low stock', open: true },
  { key: 'fa_onboarding', menu: 'Inventory', name: 'Flipkart Warehouse Onboarding', url: `${B}fa/onboarding/warehouseList`, what: 'Flipkart Assured / FBF warehouse onboarding', open: true },
  // Orders
  { key: 'orders_accept', menu: 'Orders', name: 'Active Orders → To Accept', url: `${B}active-orders?query=%7B%22activeShipmentTile%22%3A%22pendingToAccept%22%7D`, what: 'new orders to accept', open: true },
  { key: 'orders_pack', menu: 'Orders', name: 'Active Orders → To Pack (Pending Label / Pending RTD)', url: `${B}active-orders?query=%7B%22activeShipmentTile%22%3A%22pendingToPack%22%7D`, what: 'print labels (Print N Labels), re-print (Other Actions), Mark N RTD', open: true },
  { key: 'orders_dispatch', menu: 'Orders', name: 'Active Orders → To Dispatch', url: `${B}active-orders?query=%7B%22activeShipmentTile%22%3A%22pendingToDispatch%22%7D`, what: 'orders marked RTD waiting for pickup', open: true },
  { key: 'returns', menu: 'Orders', name: 'Returns', url: `${B}returnsV2`, what: 'customer and courier returns, handed over, claims', open: true },
  { key: 'cancellations', menu: 'Orders', name: 'Cancellations', url: `${B}cancelled_orders`, what: 'cancelled orders', open: true },
  { key: 'returns_insights', menu: 'Orders', name: 'Returns Insights', url: `${B}growth/returns?touch_point=orders-menu`, what: 'return rate and reasons by product', open: true },
  { key: 'cancellation_insights', menu: 'Orders', name: 'Cancellation Insights', url: `${B}growth/cancellations?touch_point=orders-menu`, what: 'cancellation rate and reasons', open: true },
  // Payments (never opened)
  { key: 'payments', menu: 'Payments', name: 'Payments Overview', url: `${B}payments/account-summary`, what: 'payout summary', open: false },
  { key: 'earnings', menu: 'Payments', name: 'Earnings Summary', url: `${B}payments/earnings-summary`, what: 'earnings', open: false },
  { key: 'order_settlements', menu: 'Payments', name: 'Search Order-wise Settlements', url: `${B}payments/order-wise-settlements`, what: 'settlement of one order', open: false },
  { key: 'service_transactions', menu: 'Payments', name: 'Services Transaction History', url: `${B}payments/service-transaction`, what: 'paid services', open: false },
  { key: 'spf', menu: 'Payments', name: 'Seller Protection Fund (SPF)', url: `${B}payments/spf`, what: 'SPF claims', open: false },
  // Growth
  { key: 'nxt_insights', menu: 'Growth', name: 'Nxt Insights (Search Trends, business insights)', url: `${B}growth/seller-insights?businessVertical=ALL&section=search_trends`, what: 'search trends and keyword volumes, business insights', open: true },
  { key: 'pricing', menu: 'Growth', name: 'Settlement Hub / Pricing recommendations', url: `${B}metrics/pricing-recommendations/pricing-central?source=nav-menu&page=recommendations&tag=boost_new_selection&model=top_listings`, what: 'price recommendations to win more sales', open: true },
  { key: 'offers', menu: 'Growth', name: 'Offers (promotions)', url: `${B}promo/fk/listV2?offerState=HIGHLY_RECOMMENDED&source=nav-menu`, what: 'Flipkart offers / deals to opt into', open: true },
  { key: 'quality', menu: 'Growth', name: 'Product Quality Insights', url: `${B}listings-management/customerFeedbackInsightsDashboard?page=portfolio&listingState=ACTIVE`, what: 'ratings, reviews and quality issues per product', open: true },
  { key: 'review_accelerator', menu: 'Growth', name: 'Review Accelerator', url: `${B}growth/review-accelerator`, what: 'programme to get early reviews', open: true },
  { key: 'growth_plans', menu: 'Growth', name: 'Flipkart Growth Plans', url: `${B}growth/account-management?touch_point=navigation-menu`, what: 'paid account management plans', open: true },
  { key: 'seller_lens', menu: 'Growth', name: 'Seller Lens', url: `${B}content?page=seller-lens`, what: 'content and image insights', open: true },
  { key: 'loans', menu: 'Growth', name: 'Flipkart Business Loans', url: `${B}lending?page=LANDING`, what: 'loans', open: false },
  // Ads
  { key: 'ads_campaigns', menu: 'Ads', name: 'Campaign Manager', url: `${B}ads/campaigns`, what: 'all ad campaigns, budget, spend, ROI', open: true },
  { key: 'ads_rules', menu: 'Ads', name: 'Smart Rules', url: `${B}ads/rules-automation/campaign-level`, what: 'automatic campaign rules', open: true },
  { key: 'ads_reports', menu: 'Ads', name: 'Ads Reports (Other Reports: PLA + Consolidated FSN)', url: `${B}ads/reports/others`, what: 'ad spend reports, one month per file', open: true },
  { key: 'ads_wallet', menu: 'Ads', name: 'Ads Wallet', url: `${B}ads/wallet/summary`, what: 'wallet balance, top-ups, redeem', open: false },
  { key: 'ads_offers', menu: 'Ads', name: 'Ads Offers', url: `${B}ads/offers`, what: 'ad credit offers', open: true },
  { key: 'ads_launchpad', menu: 'Ads', name: 'New Listing Launchpad', url: `${B}ads/explore-recommendations`, what: 'ad suggestions for new listings', open: true },
  { key: 'ads_recommendations', menu: 'Ads', name: 'Ads Recommendations', url: `${B}ads/recommendation-center`, what: 'Flipkart ad suggestions', open: true },
  { key: 'keyword_planner', menu: 'Ads', name: 'Keyword Planner', url: `${B}ads/keyword-planner`, what: 'ad keyword ideas and bids', open: true },
  // Reports
  { key: 'reports', menu: 'Reports', name: 'Reports Centre', url: `${B}metrics/report-centre`, what: 'Orders, Settled Transactions, GSTR, Sales, TDS, Profit and Loss reports (request then download)', open: true },
  // Partner Services
  { key: 'partner_services', menu: 'Partner Services', name: 'All Services', url: `${B}partner-services/home`, what: 'photography, cataloguing, packaging partners', open: true },
  { key: 'my_services', menu: 'Partner Services', name: 'My Services', url: `${B}partner-services/my-services`, what: 'services bought', open: true },
  // Help
  { key: 'tickets', menu: 'Help', name: 'My Tickets', url: `${B}sellerSupport/manageTickets/general/tickets`, what: 'support tickets raised with Flipkart', open: true },
  { key: 'help', menu: 'Help', name: 'Help Centre (raise a ticket)', url: `${B}assistance/node/I_WANT_TO_RESCHEDULE_MY_PICK_UP`, what: 'help topics, Raise Ticket', open: true },
];

/** Compact text for the manager prompt. */
export function flipkartMapText(): string {
  const by = new Map<string, FkPage[]>();
  for (const p of FLIPKART_PAGES) by.set(p.menu, [...(by.get(p.menu) ?? []), p]);
  return [...by.entries()].map(([menu, ps]) => `${menu}: ${ps.map((p) => `${p.name} [${p.key}${p.open ? '' : ', bot never opens'}] (${p.what})`).join('; ')}`).join('\n');
}

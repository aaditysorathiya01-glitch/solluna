/** The public address (APP_URL, read at build time): canonical links, robots.txt and sitemap.xml. */
export const SITE_URL = (process.env.APP_URL ?? 'https://solluna.co.in').replace(/\/$/, '');
/** Pages for search engines. Everything behind a sign-in stays out (app/robots.ts). */
export const PUBLIC_PAGES = ['/', '/services', '/about', '/faq', '/contact', '/help/add-solluna-user', '/register', '/terms', '/privacy', '/refund-policy'];

// /api/* is proxied to the NestJS API by app/api/[...path]/route.ts (runtime API_URL).

/** @type {import('next').NextConfig} */
export default {
  poweredByHeader: false,
  // Shared label cropping code lives in platform/packages/labels (also used by the API).
  experimental: { externalDir: true },
  // Once APP_URL is https://solluna.co.in (read at build time), pages on app.solluna.co.in move there, so nobody signs in
  // twice. /api stays on both: the ops mailbox and Razorpay post to it.
  async redirects() {
    const old = { source: '/index.html', destination: '/', permanent: true }; // the former website's address in Google
    if ((process.env.APP_URL ?? '').replace(/\/$/, '') !== 'https://solluna.co.in') return [old];
    return [old, { source: '/:path((?!api/|_next/).*)', has: [{ type: 'host', value: 'app.solluna.co.in' }], destination: 'https://solluna.co.in/:path', permanent: false }];
  },
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        { key: 'X-Frame-Options', value: 'DENY' },
        // HSTS here as well as in Caddy, so hosts without Caddy (the Render preview) send it too.
        { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      ],
    }];
  },
};

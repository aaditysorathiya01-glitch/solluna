import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/site';

export const dynamic = 'force-static';
export default function robots(): MetadataRoute.Robots {
  if (process.env.PREVIEW_BANNER) return { rules: { userAgent: '*', disallow: '/' } };
  return { rules: { userAgent: '*', allow: '/', disallow: ['/api/', '/dashboard', '/ops', '/invoices/', '/labels/', '/reports/', '/reset-password', '/verify-email'] }, sitemap: `${SITE_URL}/sitemap.xml` };
}

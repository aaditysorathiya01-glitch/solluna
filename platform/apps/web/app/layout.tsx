import type { Metadata } from 'next';
import './globals.css';
import { SITE_URL } from '@/lib/site';

const TITLE = 'SOLLUNA — Amazon & Flipkart Account Management for Indian Sellers';
const DESCRIPTION = 'SOLLUNA manages Amazon and Flipkart seller accounts in India: listings, ads, stock, daily shipping labels, returns and monthly P&L, with your own manager. Plans from ₹1,999/month + GST.';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: TITLE,
  description: DESCRIPTION,
  applicationName: 'SOLLUNA',
  // Every page names its own address on the official domain, so Google does not list the onrender.com copy.
  alternates: { canonical: './' },
  openGraph: { type: 'website', siteName: 'SOLLUNA', locale: 'en_IN', url: './', images: [{ url: '/brand/icon-512.png', width: 512, height: 512, alt: 'SOLLUNA' }] },
  twitter: { card: 'summary', images: ['/brand/icon-512.png'] },
  icons: { icon: [{ url: '/brand/favicon-64.png', sizes: '64x64', type: 'image/png' }, { url: '/brand/icon-512.png', sizes: '512x512', type: 'image/png' }], apple: '/brand/apple-icon.png' },
  // Temporary test environments (PREVIEW_BANNER set) are kept out of search engines.
  ...(process.env.PREVIEW_BANNER ? { robots: { index: false, follow: false } } : {}),
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-IN">
      <body className="min-h-screen font-sans">
        {process.env.PREVIEW_BANNER && (
          <div role="note" className="bg-amber-100 px-4 py-1.5 text-center text-xs font-medium text-amber-900">{process.env.PREVIEW_BANNER}</div>
        )}
        {children}
      </body>
    </html>
  );
}

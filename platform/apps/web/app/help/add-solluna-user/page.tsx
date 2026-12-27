import type { Metadata } from 'next';
import { PageShell } from '@/components/Site';
import { FEATURES } from '../../../../../packages/permissions/src/features';
import { amazonAccess } from '../../../../../packages/permissions/src/marketplace-access';
import { GuideShots } from './GuideShots';

export const metadata: Metadata = { title: 'Add SOLLUNA as a user — SOLLUNA', description: 'Step-by-step: give SOLLUNA access to your Flipkart Seller Hub or Amazon Seller Central without sharing your password.' };

const OPS = { name: process.env.OPS_USER_NAME ?? 'SOLLUNA Operations', email: process.env.OPS_USER_EMAIL ?? 'ops@solluna.co.in', role: process.env.OPS_USER_ROLE ?? 'Admin' };

const GUIDES = {
  flipkart: {
    title: 'Flipkart Seller Hub',
    steps: [
      'Open Seller Hub and click your store name (top right) → Profile.',
      'On the Profile page, open Manage Users (click View).',
      'Click Add New User.',
      `Fill in Role: ${OPS.role}, Name: ${OPS.name}, Email Id: ${OPS.email}, Phone number: your own mobile number, then click Save. We receive an invite email and confirm it from our side.`,
    ],
  },
  amazon: {
    title: 'Amazon Seller Central',
    steps: [
      'Open Seller Central and click the Settings icon (gear, top right).',
      'Click Manage permissions.',
      'On Manage Employees, click Actions → Invite Employee.',
      `Fill in Name: ${OPS.name} and E-mail: ${OPS.email}, keep sellerCentral ticked, then click Send Invite. After we accept, click Confirm next to SOLLUNA, then Manage permissions → SOLLUNA → Manage. Set only the areas in the list below that belong to your plan, then Continue. Bank and payment sections are not needed.`,
    ],
  },
} as const;

const PLAN_ACCESS = (['RESELLER', 'GROWTH', 'PREMIUM'] as const).map((p) => ({ p, rows: amazonAccess((k) => FEATURES[k].plans[p].enabled) }));

function AmazonAreas() {
  const areas = PLAN_ACCESS[2].rows.map((r) => ({ area: r.area, why: r.why, levels: PLAN_ACCESS.map(({ rows }) => rows.find((x) => x.area === r.area)?.level ?? 'None') }));
  return (
    <div className="mt-6" data-testid="amazon-access">
      <table className="block w-full text-left sm:table text-sm">
        <caption className="mb-2 block sm:table-caption text-left text-sm font-semibold">Areas to set on Amazon, by plan</caption>
        <thead className="hidden sm:table-header-group"><tr className="border-b border-ink/10 text-xs text-ink-3"><th className="py-2 pr-3 font-medium">Area</th><th className="py-2 pr-3 font-medium">Reseller</th><th className="py-2 pr-3 font-medium">Growth</th><th className="py-2 font-medium">Premium</th></tr></thead>
        <tbody className="block sm:table-row-group">{areas.map((a) => <tr key={a.area} className="grid grid-cols-3 border-b border-ink/5 py-2 align-top sm:table-row"><td className="col-span-3 sm:py-2 sm:pr-3">{a.area}<span className="block text-xs text-ink-3">{a.why}</span></td>{a.levels.map((l, i) => <td key={i} className={`whitespace-nowrap pt-2 sm:py-2 sm:pr-3 ${l === 'None' ? 'text-ink-3' : ''}`}><span className="block text-xs text-ink-3 sm:hidden">{['Reseller', 'Growth', 'Premium'][i]}</span>{l}</td>)}</tr>)}</tbody>
      </table>
      <p className="mt-2 text-xs text-ink-3">Leave everything else on None. Names on Amazon can differ a little.</p>
    </div>
  );
}

export default async function AddSollunaUser({ searchParams }: { searchParams: Promise<{ mp?: string }> }) {
  const { mp } = await searchParams;
  const order = mp === 'amazon' ? (['amazon', 'flipkart'] as const) : (['flipkart', 'amazon'] as const);
  return (
    <PageShell eyebrow="Help" title="Add SOLLUNA as a user" intro="SOLLUNA never needs your password or OTP. You add SOLLUNA as a user on your seller account, and you can remove it at any time.">
      <div className="max-w-3xl space-y-8">
        {order.map((key) => (
          <section key={key} id={key} className="rounded-2xl border border-ink/10 bg-white p-6" aria-label={GUIDES[key].title}>
            <h2 className="font-display text-2xl">{GUIDES[key].title}</h2>
            <ol className="mt-4 space-y-4">
              {GUIDES[key].steps.map((s, i) => (
                <li key={s} className="space-y-2">
                  <p className="text-sm leading-6"><span className="mr-2 font-semibold">{i + 1}.</span>{s}</p>
                  <GuideShots src={`/guides/${key}-${i + 1}.png`} alt={`${GUIDES[key].title} step ${i + 1}`} />
                </li>
              ))}
            </ol>
            {key === 'amazon' && <AmazonAreas />}
          </section>
        ))}
        <p className="text-sm text-ink-3">Stuck on a step? Send a screenshot to your manager in Manager Chat.</p>
      </div>
    </PageShell>
  );
}

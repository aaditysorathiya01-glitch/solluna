import type { Page } from 'playwright-core';

/**
 * Flipkart Seller Hub "Add a Single Listing" → product details page (learned 29 Nov 2026).
 * Four tabs (ids end with the key): tab_product_images, tab_selling_info ("Price, Stock and Shipping Information"),
 * tab_product_info ("Product Description"), tab_optional_product_info ("Additional Description (Optional)").
 * Each attribute is a row: [class*=EditAttributeItemWrapper] → label [class*=AttributeItemLabelName] (+ <sup>* when
 * mandatory, tooltip [class*=TooltipContent]) and the field: plain input (text/number/date), textarea, a single select
 * ([class*=SingleSelectContainer]: combobox button + popover of radios named "<attr>_0_value"), a multi select
 * ([class*=MultiSelectFieldWrapper]: popover of checkboxes) or a tag box ("Multiple values allowed. Press Enter…").
 * A unit dropdown sits in [class*=AttributeItemQualifierWrapper]; a fixed unit (INR, CM, KG…) is plain text.
 * The popovers are in the DOM while closed, so options are read without opening them.
 * Images: click #thumbnail_<n> (Front View, Back View…), then set the file on #upload-image (.jpg/.png).
 */
export type FkKind = 'text' | 'number' | 'date' | 'textarea' | 'single' | 'multi' | 'tags';
export interface FkRow {
  tab: FkTab; index: number; label: string; required: boolean; help: string; kind: FkKind;
  attr?: string; options?: string[]; unit?: string; unitOptions?: string[]; value: string; disabled?: boolean;
}
export type FkTab = 'tab_selling_info' | 'tab_product_info' | 'tab_optional_product_info';
export const FK_TABS: FkTab[] = ['tab_selling_info', 'tab_product_info', 'tab_optional_product_info'];
export const TAB_NAME: Record<FkTab, string> = { tab_selling_info: 'Price, Stock and Shipping', tab_product_info: 'Product Description', tab_optional_product_info: 'Additional Description' };
// A grouped attribute (package Length / Breadth / Height / Weight) nests one AttributeWrapper per box inside the item
// wrapper: those inner rows count, the outer wrapper does not.
const ROW = '[class*="EditAttributeItemWrapper"]:not(:has([class*="styles__AttributeWrapper"])), [class*="styles__AttributeWrapper"]';
export const ROW_SEL = ROW;

export async function openTab(page: Page, tab: FkTab | 'tab_product_images') {
  await page.locator(`button[id$="${tab}"]`).first().click({ timeout: 15_000 });
  await page.waitForTimeout(2500);
}

/** Every attribute row of the open tab (visible rows only: Flipkart renders the active tab). */
export async function readRows(page: Page, tab: FkTab): Promise<FkRow[]> {
  const rows = await page.evaluate((ROW) => {
    const txt = (e: Element | null | undefined) => ((e as HTMLElement | null)?.innerText ?? e?.textContent ?? '').replace(/\s+/g, ' ').trim();
    return Array.from(document.querySelectorAll(ROW)).map((row, index) => {
      const r = (row as HTMLElement).getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return null;
      const nameEl = row.querySelector('[class*="AttributeItemLabelName"]');
      const label = txt(nameEl).replace(/\*\s*$/, '').trim();
      const required = Boolean(nameEl?.querySelector('sup'));
      const help = txt(row.querySelector('[class*="TooltipContent"]'));
      const field = row.querySelector('[class*="EditAttributeFieldWrapper"]') ?? row;
      const qual = field.querySelector('[class*="AttributeItemQualifierWrapper"]');
      const radios = (root: Element) => Array.from(root.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
      const optLabels = (root: Element) => radios(root).map((i) => i.getAttribute('data-label') ?? '').filter((x) => x && !/^select one$/i.test(x));
      let kind = 'text'; let options: string[] | undefined; let attr: string | undefined; let value = '';
      const multi = field.querySelector('[class*="MultiSelectFieldWrapper"]');
      const single = Array.from(field.querySelectorAll('[class*="SingleSelectContainer"]')).find((s) => !qual?.contains(s));
      const input = Array.from(field.querySelectorAll('input:not([type="radio"]):not([type="checkbox"]):not([id^="checkmarkgroup-search"]):not([id*="-search"]), textarea')).find((i) => !qual?.contains(i)) as HTMLInputElement | undefined;
      if (multi) {
        kind = 'multi';
        options = Array.from(multi.querySelectorAll('input[type="checkbox"]')).filter((c) => !/select_all/.test(c.id)).map((c) => txt(multi.querySelector(`label[for="${CSS.escape(c.id)}"]`))).filter(Boolean);
        // Ticked options (readonly checkboxes keep .checked); "2 Selected" on the button is only a count.
        value = Array.from(multi.querySelectorAll('input[type="checkbox"]')).filter((c) => !/select_all/.test(c.id) && (c as HTMLInputElement).checked).map((c) => txt(multi.querySelector(`label[for="${CSS.escape(c.id)}"]`))).filter(Boolean).join(', ');
      } else if (single) {
        kind = 'single'; options = optLabels(single);
        attr = radios(single)[0]?.name?.replace(/_0_value$/, '');
        value = txt(single.querySelector('[class*="ButtonText"]'));
      } else if (field.querySelector('.rti--container')) {
        // Tag box ("Multiple values allowed"): each value is a pill [role=tab][value]; the typing box may be hidden.
        kind = 'tags';
        value = Array.from(field.querySelectorAll('.rti--container [role="tab"]')).map((x) => x.getAttribute('value') ?? txt(x)).filter(Boolean).join(' ; ');
      } else if (input) {
        kind = input.tagName === 'TEXTAREA' ? 'textarea' : /multiple values allowed/i.test(txt(field)) ? 'tags' : input.type === 'number' ? 'number' : input.type === 'date' ? 'date' : 'text';
        const nums = Array.from(field.querySelectorAll('input[type="number"]')).filter((i) => !qual?.contains(i)) as HTMLInputElement[];
        value = kind === 'tags' ? Array.from(field.querySelectorAll('[class*="Chip"], [class*="Tag"]')).map(txt).filter(Boolean).join(', ') : nums.length > 1 ? (nums.every((x) => x.value) ? nums.map((x) => x.value).join('|') : '') : input.value;
      }
      if (/^select$/i.test(value)) value = '';
      let unit: string | undefined; let unitOptions: string[] | undefined;
      if (qual) { unitOptions = optLabels(qual); unit = txt(qual.querySelector('[class*="ButtonText"]')) || undefined; }
      else {
        // A fixed unit is the plain text left in the field after the input (INR, CM, KG, DAY, PERCENTAGE…).
        const rest = txt(field.querySelector('[class*="AttributeItemFormElementWrapper"]')?.parentElement).replace(/Multiple values allowed.*$/i, '').replace(/0\/\d+$/, '').trim();
        if (/^[A-Za-z%]{1,12}$/.test(rest)) unit = rest;
      }
      const disabled = Boolean((input as HTMLInputElement | undefined)?.disabled || single?.querySelector('button[role="combobox"][disabled], button[role="combobox"][aria-disabled="true"]'));
      return { index, label, required, help: help.slice(0, 200), kind, attr, options, unit, unitOptions, value, disabled };
    }).filter(Boolean);
  }, ROW);
  return (rows as Omit<FkRow, 'tab'>[]).filter((r) => r.label).map((r) => ({ ...r, tab, kind: r.kind as FkKind }));
}

const exact = (s: string) => new RegExp(`^\\s*${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');

/** Picks options in an open popover (single: one radio; multi: checkboxes) by visible text. */
async function choose(page: Page, scope: ReturnType<Page['locator']>, values: string[]) {
  const trigger = scope.locator('button[role="combobox"]').first();
  await trigger.click({ timeout: 10_000 });
  await page.waitForTimeout(500);
  const dialog = scope.locator('[role="dialog"]').first();
  for (const v of values) {
    const search = dialog.locator('input[type="text"]').first();
    if (await search.isVisible().catch(() => false)) { await search.fill(''); await search.pressSequentially(v.slice(0, 30), { delay: 25 }); await page.waitForTimeout(400); }
    const label = dialog.locator('label').filter({ hasText: exact(v) }).first();
    // A multi select's option that is already ticked would be unticked by a click: leave it.
    const forId = await label.getAttribute('for').catch(() => null);
    const box = forId ? dialog.locator(`input[type="checkbox"][id="${forId.replace(/"/g, '\\"')}"]`).first() : null;
    if (box && await box.count() && await box.evaluate((e) => (e as HTMLInputElement).checked).catch(() => false)) continue;
    await label.click({ timeout: 8_000 });
    await page.waitForTimeout(300);
  }
  // Multi selects stay open; a single select closes itself.
  if (await dialog.isVisible().catch(() => false)) {
    const apply = dialog.getByRole('button', { name: /^(apply|done|ok)$/i }).first();
    if (await apply.isVisible().catch(() => false)) await apply.click().catch(() => undefined);
    else await page.keyboard.press('Escape').catch(() => undefined);
  }
}

/** Fills one row (and its unit, when Flipkart offers a unit list). Throws with a short reason on failure. */
export async function fillRow(page: Page, row: FkRow, value: string, unit?: string) {
  const el = page.locator(ROW).nth(row.index);
  await el.scrollIntoViewIfNeeded().catch(() => undefined);
  const field = el.locator('[class*="EditAttributeFieldWrapper"]').first();
  if (row.kind === 'single' || row.kind === 'multi') {
    const vals = row.kind === 'multi' ? value.split(/\s*[,;]\s*/).filter(Boolean) : [value];
    const wanted = vals.map((v) => row.options?.find((o) => o.toLowerCase() === v.toLowerCase()) ?? null);
    if (wanted.some((w) => !w)) throw new Error(`"${value}" is not one of Flipkart's options`);
    await choose(page, field.locator(row.kind === 'multi' ? '[class*="MultiSelectFieldWrapper"]' : '[class*="SingleSelectContainer"]').first(), wanted as string[]);
  } else {
    const input = field.locator('input:not([type="radio"]):not([type="checkbox"]):not([id*="search"]), textarea').first();
    if (value.includes('|')) {
      // One row, several boxes (package Length · Breadth · Height · Weight), in the order shown.
      const boxes = field.locator('input[type="number"], input[type="text"]:not([id*="search"])');
      const parts = value.split('|');
      if ((await boxes.count()) < parts.length) throw new Error(`expected ${parts.length} boxes in this row`);
      for (let i = 0; i < parts.length; i++) { const b = boxes.nth(i); await b.click({ timeout: 8_000 }); await b.fill(''); await b.fill(String(Number(parts[i]))); await page.keyboard.press('Tab').catch(() => undefined); }
    } else if (row.kind === 'tags') {
      const have = new Set((row.value || '').split(' ; ').map((x) => x.trim().toLowerCase()).filter(Boolean));
      const box = field.locator('.rti--container input, input[type="text"]:not([id*="search"])').first();
      for (const v of value.split(/\s*[;\n]\s*/).map((x) => x.trim()).filter(Boolean).slice(0, 30)) {
        if (have.has(v.toLowerCase())) continue;
        if (!(await box.isVisible().catch(() => false))) await field.locator('.rti--container').first().click().catch(() => undefined);
        await box.click({ timeout: 8_000 }); await box.fill(v.replace(/\s*,\s*/g, ' / ').slice(0, 300)); await page.keyboard.press('Enter'); await page.waitForTimeout(200);
      }
    } else if (row.kind === 'date') {
      const iso = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
      if (!iso) throw new Error(`date "${value}" must be YYYY-MM-DD`);
      await input.fill(iso);
    } else {
      await input.click({ timeout: 8_000 });
      await input.fill('');
      await input.fill(row.kind === 'number' ? String(Number(value)) : value.slice(0, row.kind === 'textarea' ? 5000 : 500));
      await page.keyboard.press('Tab').catch(() => undefined);
    }
  }
  if (unit && row.unitOptions?.length) {
    const u = row.unitOptions.find((o) => o.toLowerCase() === unit.toLowerCase());
    if (!u) throw new Error(`unit "${unit}" is not offered (${row.unitOptions.join(', ')})`);
    if (u !== row.unit) await choose(page, field.locator('[class*="AttributeItemQualifierWrapper"] [class*="SingleSelectContainer"]').first(), [u]);
  }
  await page.waitForTimeout(250);
}

/** Images in Flipkart's slot order (Front View first). Only .jpg / .png are accepted by Seller Hub. */
export async function uploadImages(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  await openTab(page, 'tab_product_images');
  const done: string[] = [];
  for (let i = 0; i < Math.min(files.length, 5); i++) {
    await page.locator(`#thumbnail_${i}`).first().click({ timeout: 10_000 });
    await page.waitForTimeout(800);
    await page.locator('#upload-image').first().setInputFiles(files[i], { timeout: 15_000 });
    await page.waitForTimeout(5000);
    done.push(files[i].name);
  }
  return done;
}

/** Flipkart's own red messages under fields (after a save attempt). */
export async function fieldErrors(page: Page) {
  return page.evaluate((ROW) => Array.from(document.querySelectorAll(ROW)).map((row) => {
    const label = ((row.querySelector('[class*="AttributeItemLabelName"]') as HTMLElement | null)?.innerText ?? '').replace(/\*\s*$/, '').trim();
    const err = Array.from(row.querySelectorAll('[class*="rror"], [class*="Indicator"]')).map((e) => (e as HTMLElement).innerText?.trim()).filter(Boolean).join(' ');
    return err ? `${label}: ${err}` : '';
  }).filter(Boolean), ROW);
}

/**
 * Changes numbers inside an old Excel file (.xls) without writing the file anew: only the bytes of those cells change, so sheets,
 * formats, hidden columns and the size stay exactly as Flipkart made them (owner's rule for the listing file, 1 Jan 2027).
 */
type Cell = { v: string | number; kind: 'NUMBER' | 'RK' | 'MULRK' | 'TEXT' | 'OTHER'; at: number; xf: number };
/** recs: the cell records of each row in file order, blank ones too. */
export interface Sheet { name: string; rows: Map<number, Map<number, Cell>>; recs: Map<number, { at: number; end: number; first: number; last: number; blank: boolean }[]>; rowAt: Map<number, number> }
const END = 0xfffffffa;

export class Xls {
  readonly sheets: Sheet[] = [];
  private buf: Buffer;
  private stream: Buffer;
  private places: number[] = []; // file position of every chunk of the workbook stream
  private chunk = 512;
  private big = true;
  private fatSectors: number[] = [];
  private sizeAt = 0; // where the directory keeps the length of the workbook stream
  private chainSectors: number[] = [];
  private readonly adds: { at: number; cut: number; put: Buffer }[] = [];

  get added() { return this.adds.length; }

  constructor(file: Buffer) {
    this.buf = Buffer.from(file);
    const b = this.buf;
    if (b.length < 1536 || b.readUInt32BE(0) !== 0xd0cf11e0) throw new Error('this is not an .xls file');
    const size = 1 << b.readUInt16LE(30), mini = 1 << b.readUInt16LE(32), cutoff = b.readUInt32LE(56);
    const pos = (s: number) => (s + 1) * size;
    const fatSectors: number[] = [];
    for (let i = 0; i < 109; i++) { const s = b.readUInt32LE(76 + i * 4); if (s < END) fatSectors.push(s); }
    for (let s = b.readUInt32LE(68), n = b.readUInt32LE(72); n > 0 && s < END; n--) {
      for (let i = 0; i < size / 4 - 1; i++) { const x = b.readUInt32LE(pos(s) + i * 4); if (x < END) fatSectors.push(x); }
      s = b.readUInt32LE(pos(s) + size - 4);
    }
    this.fatSectors = fatSectors;
    const fat = (s: number) => b.readUInt32LE(pos(fatSectors[Math.floor(s / (size / 4))]) + (s % (size / 4)) * 4);
    const chain = (s: number) => { const out: number[] = []; while (s < END) { out.push(s); if (out.length > b.length / size + 1) throw new Error('the .xls file is damaged'); s = fat(s); } return out; };
    let book: { start: number; size: number } | undefined, root: { start: number } | undefined;
    for (const s of chain(b.readUInt32LE(48))) for (let o = pos(s); o < pos(s) + size; o += 128) {
      const name = b.toString('utf16le', o, o + Math.max(0, b.readUInt16LE(o + 64) - 2));
      const e = { start: b.readUInt32LE(o + 116), size: b.readUInt32LE(o + 120) };
      if (b[o + 66] === 5) root = e; else if (name === 'Workbook') { book = e; this.sizeAt = o + 120; }
    }
    if (!book || !root) throw new Error('the .xls file has no workbook of Excel 97 or newer');
    if (book.size >= cutoff) { this.chunk = size; this.chainSectors = chain(book.start); this.places = this.chainSectors.map(pos); } else {
      this.big = false;
      const host = chain(root.start), minifat = chain(b.readUInt32LE(60));
      this.chunk = mini;
      for (let s = book.start; s < END; s = b.readUInt32LE(pos(minifat[Math.floor(s / (size / 4))]) + (s % (size / 4)) * 4)) this.places.push(pos(host[Math.floor((s * mini) / size)]) + ((s * mini) % size));
    }
    this.stream = Buffer.concat(this.places.map((p) => b.subarray(p, p + this.chunk))).subarray(0, book.size);
    this.parse();
  }

  private parse() {
    const s = this.stream, sst: string[] = [], names = new Map<number, string>();
    let sheet: Sheet | null = null, depth = 0;
    const put = (o: number, c: Omit<Cell, 'xf'>, col = s.readUInt16LE(o + 2), xf = s.readUInt16LE(o + 4)) => {
      const r = s.readUInt16LE(o); const row = sheet!.rows.get(r) ?? new Map<number, Cell>(); row.set(col, { ...c, xf }); sheet!.rows.set(r, row);
    };
    for (let p = 0; p + 4 <= s.length;) {
      const id = s.readUInt16LE(p), len = s.readUInt16LE(p + 2), o = p + 4;
      if (id === 0x2f) throw new Error('the .xls file is password protected');
      if (id === 0x85) names.set(s.readUInt32LE(o), this.text(o + 6, s[o + 6], 1));
      else if (id === 0xfc) this.strings(p, sst);
      else if (id === 0x809) { if (!depth++ && names.has(p)) { sheet = { name: names.get(p)!, rows: new Map(), recs: new Map(), rowAt: new Map() }; this.sheets.push(sheet); } } else if (id === 0x0a) { if (!--depth) sheet = null; } else if (sheet && depth === 1) {
        if (id === 0x208) sheet.rowAt.set(s.readUInt16LE(o), o);
        if ([0xfd, 0x203, 0x27e, 0xbd, 0x204, 0x06, 0x201, 0xbe, 0x205].includes(id)) {
          const first = s.readUInt16LE(o + 2), list = sheet.recs.get(s.readUInt16LE(o)) ?? [];
          list.push({ at: p, end: o + len, first, last: id === 0xbd || id === 0xbe ? s.readUInt16LE(o + len - 2) : first, blank: id === 0x201 || id === 0xbe });
          sheet.recs.set(s.readUInt16LE(o), list);
        }
        if (id === 0xfd) put(o, { v: sst[s.readUInt32LE(o + 6)] ?? '', kind: 'TEXT', at: o });
        else if (id === 0x203) put(o, { v: s.readDoubleLE(o + 6), kind: 'NUMBER', at: o });
        else if (id === 0x27e) put(o, { v: rk(s.readUInt32LE(o + 6)), kind: 'RK', at: o });
        else if (id === 0xbd) for (let c = s.readUInt16LE(o + 2), q = o + 4; q + 6 <= o + len - 2; c++, q += 6) put(o, { v: rk(s.readUInt32LE(q + 2)), kind: 'MULRK', at: q }, c, s.readUInt16LE(q));
        else if (id === 0x204) put(o, { v: this.text(o + 8, s.readUInt16LE(o + 6), 0), kind: 'OTHER', at: o });
        else if (id === 0x06) put(o, { v: s.readUInt16LE(o + 12) === 0xffff ? '' : s.readDoubleLE(o + 6), kind: 'OTHER', at: o });
      }
      p = o + len;
    }
  }
  /** `skip`: bytes between o and the flag byte. */
  private text(o: number, n: number, skip: number) { const f = this.stream[o + skip]; const a = o + skip + 1; return f & 1 ? this.stream.toString('utf16le', a, a + n * 2) : this.stream.toString('latin1', a, a + n); }

  /** The shared texts; one may go on in the next CONTINUE record, which then starts with its own flag byte. */
  private strings(p: number, out: string[]) {
    const s = this.stream;
    const parts: [number, number][] = [[p + 4, p + 4 + s.readUInt16LE(p + 2)]];
    for (let q = parts[0][1]; q + 4 <= s.length && s.readUInt16LE(q) === 0x3c; q = parts[parts.length - 1][1]) parts.push([q + 4, q + 4 + s.readUInt16LE(q + 2)]);
    let i = 0, o = parts[0][0] + 8;
    const total = s.readUInt32LE(parts[0][0] + 4);
    const next = () => { if (++i >= parts.length) throw new Error('the .xls file is cut off'); o = parts[i][0]; };
    const skip = (n: number) => { while (n > 0) { if (o >= parts[i][1]) next(); const k = Math.min(n, parts[i][1] - o); o += k; n -= k; } };
    while (out.length < total) {
      if (o >= parts[i][1]) next();
      const n = s.readUInt16LE(o); let f = s[o + 2]; o += 3;
      let runs = 0, ext = 0;
      if (f & 8) { runs = s.readUInt16LE(o); o += 2; }
      if (f & 4) { ext = s.readUInt32LE(o); o += 4; }
      let t = '';
      for (let left = n; left > 0;) {
        if (o >= parts[i][1]) { next(); f = s[o++]; }
        const w = f & 1 ? 2 : 1, k = Math.min(left, Math.floor((parts[i][1] - o) / w));
        if (!k) throw new Error('the .xls file is cut off');
        t += s.toString(w === 2 ? 'utf16le' : 'latin1', o, o + k * w); o += k * w; left -= k;
      }
      skip(runs * 4 + ext);
      out.push(t);
    }
  }

  private write(at: number, bytes: Buffer) { for (let i = 0; i < bytes.length; i++) { this.stream[at + i] = bytes[i]; this.buf[this.places[Math.floor((at + i) / this.chunk)] + ((at + i) % this.chunk)] = bytes[i]; } }

  /** A whole number in a cell that already holds a number or a text. */
  set(sheet: Sheet, row: number, col: number, n: number) {
    const c = sheet.rows.get(row)?.get(col);
    if (!Number.isInteger(n) || n < 0 || n > 1e8) throw new Error('only whole numbers');
    if (!c) return this.fill(sheet, row, col, n);
    if (c.kind === 'OTHER') throw new Error(`row ${row + 1}: the cell holds a formula`);
    const short = Buffer.alloc(4); short.writeUInt32LE(((n << 2) | 2) >>> 0);
    if (c.kind === 'NUMBER') { const d = Buffer.alloc(8); d.writeDoubleLE(n); this.write(c.at + 6, d); } else if (c.kind === 'MULRK') this.write(c.at + 2, short);
    else { // a text cell and a short number take the same room
      if (c.kind === 'TEXT') this.write(c.at - 4, Buffer.from([0x7e, 0x02]));
      this.write(c.at + 6, short); c.kind = 'RK';
    }
    c.v = n;
  }
  /** An empty cell: the number gets its own record, in the look of its blank cell or of its column. */
  private fill(sheet: Sheet, row: number, col: number, n: number) {
    const s = this.stream, list = sheet.recs.get(row);
    if (!list?.length) throw new Error(`row ${row + 1} is empty`);
    const rec = (xf: number) => { const b = Buffer.alloc(14); b.writeUInt16LE(0x27e, 0); b.writeUInt16LE(10, 2); b.writeUInt16LE(row, 4); b.writeUInt16LE(col, 6); b.writeUInt16LE(xf, 8); b.writeUInt32LE(((n << 2) | 2) >>> 0, 10); return b; };
    const over = list.find((x) => x.first <= col && x.last >= col);
    if (over) {
      if (!over.blank) throw new Error(`row ${row + 1}: the cell cannot be read`);
      const parts: Buffer[] = [];
      for (let c = over.first; c <= over.last; c++) {
        const xf = s.readUInt16LE(over.at + 8 + (c - over.first) * 2);
        if (c === col) parts.push(rec(xf)); else { const b = Buffer.alloc(10); b.writeUInt16LE(0x201, 0); b.writeUInt16LE(6, 2); b.writeUInt16LE(row, 4); b.writeUInt16LE(c, 6); b.writeUInt16LE(xf, 8); parts.push(b); }
      }
      this.adds.push({ at: over.at, cut: over.end - over.at, put: Buffer.concat(parts) });
      return;
    }
    const seen = new Map<number, number>();
    for (const [r, cells] of sheet.rows) { const x = cells.get(col)?.xf; if (r !== sheet.rows.keys().next().value && x !== undefined) seen.set(x, (seen.get(x) ?? 0) + 1); }
    const xf = [...seen].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 15;
    this.adds.push({ at: list.find((x) => x.first > col)?.at ?? list[list.length - 1].end, cut: 0, put: rec(xf) });
    const o = sheet.rowAt.get(row);
    if (o !== undefined && s.readUInt16LE(o + 4) <= col) { const b = Buffer.alloc(2); b.writeUInt16LE(col + 1); this.write(o + 4, b); }
  }

  /** The file with every change in it. Positions kept inside the workbook move with the records added before them. */
  bytes() {
    if (!this.adds.length) return Buffer.from(this.buf);
    if (!this.big) throw new Error('the .xls file is too small to add a cell');
    const adds = [...this.adds].sort((a, b) => a.at - b.at), old = this.stream;
    if (adds.some((a, i) => i > 0 && adds[i - 1].cut > 0 && adds[i - 1].at === a.at)) throw new Error('two changes at one place');
    const to = (p: number) => p + adds.reduce((n, a) => (a.at < p ? n + a.put.length - a.cut : n), 0);
    const parts: Buffer[] = []; let from = 0;
    for (const a of adds) { parts.push(old.subarray(from, a.at), a.put); from = a.at + a.cut; }
    const now = Buffer.concat([...parts, old.subarray(from)]);
    for (let p = 0; p + 4 <= old.length;) {
      const id = old.readUInt16LE(p), len = old.readUInt16LE(p + 2), o = p + 4, q = to(p) + 4;
      if (id === 0x85) now.writeUInt32LE(to(old.readUInt32LE(o)), q);
      else if (id === 0x20b) for (let i = 16; i + 4 <= len; i += 4) now.writeUInt32LE(to(old.readUInt32LE(o + i)), q + i);
      else if (id === 0xd7) {
        const first = p - old.readUInt32LE(o); now.writeUInt32LE(to(p) - to(first), q);
        let was = first + 20, is = to(first) + 20;
        for (let i = 4; i + 2 <= len; i += 2) { was += old.readUInt16LE(o + i); const t = to(was); now.writeUInt16LE((t - is) & 0xffff, q + i); is = t; }
      }
      p = o + len;
    }
    // Room for it: free sectors at the end of the file, entered in the file's own sector table.
    const size = this.chunk, sectors = [...this.chainSectors], fat = [...this.fatSectors];
    let file = Buffer.concat([this.buf, Buffer.alloc((size - (this.buf.length % size)) % size)]);
    const enter = (s: number, v: number) => file.writeUInt32LE(v, (fat[Math.floor(s / (size / 4))] + 1) * size + (s % (size / 4)) * 4);
    const fresh = () => {
      let s = file.length / size - 1;
      if (Math.floor(s / (size / 4)) >= fat.length) {
        if (fat.length >= 109) throw new Error('the .xls file is too large to add a cell');
        file = Buffer.concat([file, Buffer.alloc(size, 0xff)]); file.writeUInt32LE(s, 76 + fat.length * 4); fat.push(s); file.writeUInt32LE(fat.length, 44); enter(s, 0xfffffffd); s++;
      }
      file = Buffer.concat([file, Buffer.alloc(size)]);
      return s;
    };
    while (sectors.length * size < now.length) { const s = fresh(); enter(sectors[sectors.length - 1], s); enter(s, 0xfffffffe); sectors.push(s); }
    sectors.forEach((s, i) => { const part = now.subarray(i * size, (i + 1) * size); part.copy(file, (s + 1) * size); });
    file.writeUInt32LE(now.length, this.sizeAt);
    return file;
  }
}
function rk(x: number) {
  let v: number;
  if (x & 2) v = (x | 0) >> 2; else { const d = Buffer.alloc(8); d.writeUInt32LE((x & 0xfffffffc) >>> 0, 4); v = d.readDoubleLE(0); }
  return x & 1 ? v / 100 : v;
}

const norm = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();
export interface ListingSheet { sheet: Sheet; head: number; sku: number; stock: number; id: number | null; names: string[] }
/** Finds the sheet, its heading row, and the SKU, stock and listing ID columns. Anything unclear stops. */
export function listingSheet(x: Xls): ListingSheet {
  for (const sheet of x.sheets) for (const [head, row] of [...sheet.rows].sort((a, b) => a[0] - b[0]).slice(0, 15)) {
    const cols = [...row].map(([c, v]) => [c, norm(v.v)] as const);
    const find = (...res: RegExp[]) => { for (const re of res) { const h = cols.filter(([, t]) => re.test(t)); if (h.length === 1) return h[0][0]; if (h.length > 1) return -1; } return null; };
    const sku = find(/^seller sku( id)?$/i, /^sku( id)?$/i);
    if (sku === null) continue;
    const stock = find(/^your stock( count)?$/i, /^stock( count)?$/i, /^(stock|listing) quantity$/i);
    if (sku < 0 || stock === null || stock < 0) throw new Error(`the stock column was not found for certain; headings: ${cols.map(([, t]) => t).join(' | ').slice(0, 900)}`);
    const id = find(/^listing id$/i);
    return { sheet, head, sku, stock, id: id !== null && id >= 0 ? id : null, names: cols.map(([, t]) => t) };
  }
  throw new Error(`no SKU heading in the file; sheets: ${x.sheets.map((s) => `${s.name} (${s.rows.size} rows: ${[...(s.rows.values().next().value ?? new Map()).values()].map((c) => norm(c.v)).join(' | ').slice(0, 300)})`).join('; ').slice(0, 900)}`);
}

/** Puts the stock of the given listings into the file. All of them must be there exactly once, or nothing is returned. */
export function setStock(file: Buffer, want: { sku: string; listingId: string; units: number }[]) {
  const x = new Xls(file), l = listingSheet(x);
  const rows = [...l.sheet.rows].filter(([r]) => r > l.head).map(([r, cells]) => ({ r, sku: norm(cells.get(l.sku)?.v), id: l.id === null ? '' : norm(cells.get(l.id)?.v) }));
  const before: Record<string, number> = {}, missing: string[] = [], kinds = new Set<string>();
  for (const w of want) {
    const hit = rows.filter((r) => r.sku === norm(w.sku) && (l.id === null || r.id === w.listingId));
    if (hit.length !== 1) { missing.push(w.sku); continue; }
    const c = l.sheet.rows.get(hit[0].r)!.get(l.stock);
    before[w.sku] = Number(c?.v || 0); kinds.add(c?.kind ?? 'EMPTY');
    if (!Number.isFinite(before[w.sku])) throw new Error(`${w.sku}: the stock cell holds "${norm(c?.v).slice(0, 40)}"`);
    x.set(l.sheet, hit[0].r, l.stock, w.units);
  }
  if (missing.length) throw new Error(`${missing.length} of ${want.length} listings are not in the file exactly once: ${missing.slice(0, 10).join(', ')}`);
  const out = x.bytes();
  // Read the result again: the asked cells changed, every other cell is the same.
  const a = new Xls(file), b = new Xls(out), count = (v: Xls) => v.sheets.reduce((n, s) => n + [...s.rows.values()].reduce((m, r) => m + r.size, 0), 0);
  if (b.sheets.length !== a.sheets.length || count(b) !== count(a) + x.added) throw new Error('check failed: cells');
  const rowsSet = new Map(want.map((w) => [rows.find((r) => r.sku === norm(w.sku) && (l.id === null || r.id === w.listingId))!.r, w.units]));
  for (const [row, units] of rowsSet) if (b.sheets[a.sheets.findIndex((s) => s.name === l.sheet.name)].rows.get(row)?.get(l.stock)?.v !== units) throw new Error(`check failed at row ${row + 1}`);
  a.sheets.forEach((s, n) => s.rows.forEach((cells, r) => cells.forEach((c, col) => {
    const now = b.sheets[n].rows.get(r)?.get(col)?.v, asked = s.name === l.sheet.name && col === l.stock ? rowsSet.get(r) : undefined;
    if (now !== (asked ?? c.v)) throw new Error(`check failed at row ${r + 1}`);
  })));
  return { file: out, before, info: `sheet ${l.sheet.name}, heading row ${l.head + 1}, ${rows.length} rows, stock column "${l.names[[...l.sheet.rows.get(l.head)!.keys()].indexOf(l.stock)]}" (${[...kinds].join('/')}), headings: ${l.names.join(' | ')}; row below: ${[...(l.sheet.rows.get(l.head + 1) ?? new Map<number, Cell>()).entries()].map(([c, v]) => `${c}:${norm(v.v).slice(0, 25)}`).join(' | ').slice(0, 500)}` };
}

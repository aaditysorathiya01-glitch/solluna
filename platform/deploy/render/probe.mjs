// Preview test helper (staff API + portal-bot probe). usage: node probe.mjs '<steps json>' [ops-flipkart|ops-amazon]
// PROBE_DIR = a private folder OUTSIDE the repo with bot-admin.json {email,password,totp}. Never commit that file or print it.
// Behind the cloud proxy: NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt
import { createHmac } from 'node:crypto'; import fs from 'node:fs';
const S = process.env.PROBE_DIR; if (!S) throw new Error('set PROBE_DIR'); fs.mkdirSync(S + '/shots', { recursive: true }); const B = 'https://solluna-preview.onrender.com/api';
const cred = JSON.parse(fs.readFileSync(S + '/bot-admin.json', 'utf8'));
function totp(secret) { const A='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits=''; for (const c of secret) bits += A.indexOf(c).toString(2).padStart(5,'0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b)=>parseInt(b,2))); const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
  const h = createHmac('sha1', key).update(m).digest(); const o = h[19]&15; return String((h.readUInt32BE(o)&0x7fffffff)%1e6).padStart(6,'0'); }
export async function token() {
  const f = S + '/token.txt'; try { const t = JSON.parse(fs.readFileSync(f, 'utf8')); if (t.until > Date.now()) return t.token; } catch {}
  const r = await fetch(B + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: cred.email, password: cred.password, code: totp(cred.totp) }) });
  const j = await r.json(); if (!r.ok) throw new Error('login ' + r.status + ' ' + JSON.stringify(j).slice(0, 200));
  const t = j.token ?? (r.headers.get('set-cookie') ?? '').match(/=([^;]+)/)?.[1]; fs.writeFileSync(f, JSON.stringify({ token: t, until: Date.now() + 11 * 3600e3 }), { mode: 0o600 }); return t;
}
export async function api(method, path, body) { const t = await token(); const r = await fetch(B + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: body ? JSON.stringify(body) : undefined }); const tx = await r.text(); let j; try { j = JSON.parse(tx); } catch { j = tx; } return { s: r.status, b: j }; }
if (import.meta.url === `file://${process.argv[1]}`) {
  const steps = JSON.parse(process.argv[2]); const profile = process.argv[3] ?? 'ops-amazon';
  const st = await api('POST', '/admin/portal-bot/probe', { steps, profile }); if (st.s >= 300) { console.log(st); process.exit(1); }
  let j; for (;;) { await new Promise((r) => setTimeout(r, 5000)); j = (await api('GET', '/admin/portal-bot/probe/' + st.b.id)).b; if (j.status !== 'RUNNING') break; }
  console.log('STATUS', j.status, j.error ?? '');
  const tag = Date.now().toString(36);
  j.shots.forEach((s, i) => { const f = `${S}/shots/${tag}-${i}.png`; if (s.png) fs.writeFileSync(f, Buffer.from(s.png, 'base64'));
    console.log(`\n### ${i} ${s.step}\nURL ${s.url}\nTITLE ${s.title}${s.error ? '\nERROR ' + s.error : ''}\nSHOT ${f}`);
    if (s.html) console.log('HTML:\n' + s.html.slice(0, Number(process.env.HTMLMAX||6000))); if (s.elements?.length) console.log('EL: ' + s.elements.slice(0, 80).join(' | ').slice(0, 4000)); });
}

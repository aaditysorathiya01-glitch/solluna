import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';

/** Cloudflare R2 (S3 API) for files and backups. Everything is encrypted here before it leaves the server. */
export type R2 = { put(key: string, body: Buffer): Promise<void>; get(key: string): Promise<Buffer | null>; del(key: string): Promise<void>; list(prefix: string): Promise<{ key: string; size: number }[]> };

const sha = (d: Buffer | string) => createHash('sha256').update(d).digest('hex');
const mac = (k: Buffer | string, d: string) => createHmac('sha256', k).update(d).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function r2FromEnv(env: NodeJS.ProcessEnv = process.env): R2 | null {
  const { R2_ACCESS_KEY_ID: id, R2_SECRET_ACCESS_KEY: secret, R2_BUCKET: bucket } = env;
  const base = env.R2_ENDPOINT ?? (env.R2_ACCOUNT_ID ? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : '');
  if (!id || !secret || !bucket || !base) return null;
  const call = async (method: string, key: string, query: Record<string, string> = {}, body?: Buffer) => {
    const url = new URL(base);
    const path = `/${[bucket, ...key.split('/').filter(Boolean)].map(enc).join('/')}`;
    const qs = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k])}`).join('&');
    const at = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
    const day = at.slice(0, 8);
    const hash = sha(body ?? '');
    const head = `host:${url.host}\nx-amz-content-sha256:${hash}\nx-amz-date:${at}\n`;
    const names = 'host;x-amz-content-sha256;x-amz-date';
    const scope = `${day}/auto/s3/aws4_request`;
    const sign = `AWS4-HMAC-SHA256\n${at}\n${scope}\n${sha([method, path, qs, head, names, hash].join('\n'))}`;
    const k = mac(mac(mac(mac(`AWS4${secret}`, day), 'auto'), 's3'), 'aws4_request');
    const res = await fetch(`${url.origin}${path}${qs ? `?${qs}` : ''}`, {
      method, body: body as unknown as BodyInit | undefined, signal: AbortSignal.timeout(120_000),
      headers: { 'x-amz-content-sha256': hash, 'x-amz-date': at, authorization: `AWS4-HMAC-SHA256 Credential=${id}/${scope}, SignedHeaders=${names}, Signature=${createHmac('sha256', k).update(sign).digest('hex')}` },
    });
    if (!res.ok && res.status !== 404) throw new Error(`file storage answered ${res.status}`);
    return res;
  };
  return {
    async put(key, body) { const r = await call('PUT', key, {}, body); if (!r.ok) throw new Error(`file storage answered ${r.status}`); await r.arrayBuffer(); },
    async get(key) { const r = await call('GET', key); const b = Buffer.from(await r.arrayBuffer()); return r.status === 404 ? null : b; },
    async del(key) { await (await call('DELETE', key)).arrayBuffer(); },
    async list(prefix) {
      const out: { key: string; size: number }[] = [];
      let token = '';
      do {
        const r = await call('GET', '', { 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) });
        const xml = await r.text();
        if (!r.ok) throw new Error('file storage bucket not found');
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) out.push({ key: /<Key>(.*?)<\/Key>/.exec(m[1])![1], size: Number(/<Size>(\d+)<\/Size>/.exec(m[1])?.[1] ?? 0) });
        token = /<NextContinuationToken>(.*?)<\/NextContinuationToken>/.exec(xml)?.[1]?.replace(/&amp;/g, '&') ?? '';
      } while (token);
      return out;
    },
  };
}

/** The key comes from DATA_ENCRYPTION_KEY: without a copy of it outside Render no backup can be opened. */
export function keyFor(purpose: string, secret = process.env.DATA_ENCRYPTION_KEY) {
  if (!secret || secret.length < 16) throw new Error('DATA_ENCRYPTION_KEY is not set');
  return Buffer.from(hkdfSync('sha256', secret, 'solluna-r2', purpose, 32));
}
export function seal(data: Buffer, key: Buffer) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([iv, c.update(data), c.final(), c.getAuthTag()]);
}
export function unseal(data: Buffer, key: Buffer) {
  const d = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  d.setAuthTag(data.subarray(-16));
  return Buffer.concat([d.update(data.subarray(12, -16)), d.final()]);
}

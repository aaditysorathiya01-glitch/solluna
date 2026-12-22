'use client';
import { useEffect, useRef, useState } from 'react';

/** Letters and digits only, so "FMPC 6809-075549" on a label equals "FMPC6809075549" in the list. */
export const compactCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** The known tracking / order ID a scanned text stands for (some QR codes hold it inside a longer text), else null. */
export function knownCode(text: string, known: string[]): string | null {
  const t = compactCode(text);
  if (t.length < 6) return null;
  return known.find((k) => compactCode(k) === t) ?? known.find((k) => compactCode(k).length >= 10 && t.includes(compactCode(k))) ?? null;
}

const cameraError = (e: unknown) => {
  const n = (e as { name?: string } | null)?.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') return 'Camera permission is off. Allow the camera for this website in your browser settings, then open the scanner again.';
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'No camera was found on this device. Type the tracking ID instead.';
  if (n === 'NotReadableError') return 'The camera is being used by another app. Close it and open the scanner again.';
  return 'The scanner could not start. Type the tracking ID instead.';
};

/**
 * Camera scanner for shipping-label barcodes (owner, 22 Dec 2026). Frames are read on the device and never uploaded.
 * It closes only on a code from the list, because a label carries several barcodes.
 */
export function BarcodeScanner({ known, onFound, onClose }: { known: string[]; onFound: (code: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const live = useRef({ known, onFound, onClose });
  live.current = { known, onFound, onClose };
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [unknown, setUnknown] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') live.current.onClose(); };
    document.addEventListener('keydown', key);
    void (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('no camera', 'NotFoundError');
        const [zx, cam] = await Promise.all([
          import('zxing-wasm/reader'),
          navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } }).then((s) => { stream = s; if (stopped) s.getTracks().forEach((t) => t.stop()); return s; }),
        ]);
        if (stopped) return;
        // Served from our own site, not from the library's CDN.
        zx.prepareZXingModule({ overrides: { locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? new URL('zxing-wasm/reader/zxing_reader.wasm', import.meta.url).toString() : prefix + path) } });
        const v = video.current!;
        v.srcObject = cam;
        await v.play();
        if (stopped) return;
        setReady(true);
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        const read = async () => {
          if (stopped) return;
          try {
            if (v.videoWidth) {
              const k = Math.min(1, 1600 / Math.max(v.videoWidth, v.videoHeight));
              canvas.width = Math.round(v.videoWidth * k); canvas.height = Math.round(v.videoHeight * k);
              ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
              const codes = (await zx.readBarcodes(ctx.getImageData(0, 0, canvas.width, canvas.height), { tryHarder: true, maxNumberOfSymbols: 8 })).filter((c) => c.isValid && c.text);
              if (stopped) return;
              for (const c of codes) {
                const hit = knownCode(c.text, live.current.known);
                if (hit) { stopped = true; navigator.vibrate?.(80); live.current.onFound(hit); return; }
              }
              const other = codes.map((c) => compactCode(c.text)).find((t) => /^[A-Z]{2,6}\d{8,}$/.test(t));
              if (other) setUnknown(other);
            }
            timer = setTimeout(() => { void read(); }, 120);
          } catch (e) { if (!stopped) setError(cameraError(e)); }
        };
        void read();
      } catch (e) { if (!stopped) setError(cameraError(e)); }
    })();
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('keydown', key); stream?.getTracks().forEach((t) => t.stop()); };
  }, []);

  return (
    <div className="fixed inset-0 !mt-0 z-50 flex items-center justify-center bg-ink/70 p-3" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Scan tracking barcode" className="card w-full max-w-lg space-y-3 p-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-display text-xl">Scan tracking barcode</h2>
          <button className="btn-ghost py-1 text-sm" onClick={onClose} autoFocus>Close</button>
        </div>
        {error ? <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p> : (
          <>
            <div className="relative overflow-hidden rounded-lg bg-ink">
              <video ref={video} playsInline muted className="aspect-[4/3] w-full object-cover" />
              <div aria-hidden className="pointer-events-none absolute inset-x-6 top-1/2 h-24 -translate-y-1/2 rounded-lg border-2 border-white/80" />
              {!ready && <p className="absolute inset-0 grid place-items-center text-sm text-white">Starting camera…</p>}
            </div>
            <p className="text-sm text-ink-3" aria-live="polite">{unknown ? `${unknown} is not in your returns yet. New returns appear after the 4 PM and 9 PM checks.` : 'Hold the barcode on the return label inside the box. The return opens by itself.'}</p>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Repeats while someone is looking: not in a hidden tab, and not after 10 minutes without a touch, key or mouse move.
 * Every request wakes the database, and its free plan counts the time it is awake (owner, 27 Dec 2026).
 */
const IDLE_MS = 10 * 60_000;
let last = Date.now();
let listening = false;
const wake = new Set<() => void>();

function listen() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  const seen = () => { const was = active(); last = Date.now(); if (!was && active()) wake.forEach((f) => f()); };
  for (const e of ['pointerdown', 'pointermove', 'keydown', 'scroll', 'focus']) window.addEventListener(e, seen, { passive: true, capture: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { last = 0; seen(); } });
}
const active = () => !document.hidden && Date.now() - last < IDLE_MS;

export function every(fn: () => unknown, ms: number): () => void {
  listen();
  const t = setInterval(() => { if (active()) fn(); }, ms);
  const now = () => { fn(); };
  wake.add(now);
  return () => { clearInterval(t); wake.delete(now); };
}

'use client';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cameraError } from './BarcodeScanner';

/** Camera inside the page (owner, 22 Dec 2026): a photo goes straight into the form and is never saved in the phone's gallery. */
export function PhotoCamera({ title, room, onPhoto, onClose }: { title: string; room: number; onPhoto: (f: File) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [taking, setTaking] = useState(false);
  const [taken, setTaken] = useState(0);

  useEffect(() => {
    let stopped = false;
    let stream: MediaStream | null = null;
    void (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('no camera', 'NotFoundError');
        const s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1440 } } });
        if (stopped) { s.getTracks().forEach((t) => t.stop()); return; }
        stream = s;
        video.current!.srcObject = s;
        await video.current!.play();
        if (!stopped) setReady(true);
      } catch (e) { if (!stopped) setError(cameraError(e, 'Choose a photo from the gallery instead.')); }
    })();
    return () => { stopped = true; stream?.getTracks().forEach((t) => t.stop()); };
  }, []);

  async function take() {
    const v = video.current;
    if (!v?.videoWidth || taking || room < 1) return;
    setTaking(true);
    try {
      const cv = document.createElement('canvas');
      cv.width = v.videoWidth; cv.height = v.videoHeight;
      cv.getContext('2d')!.drawImage(v, 0, 0);
      const blob = await new Promise<Blob | null>((res) => cv.toBlob(res, 'image/jpeg', 0.88));
      if (!blob) throw new Error('no picture');
      navigator.vibrate?.(40);
      setTaken((n) => n + 1);
      onPhoto(new File([blob], `photo-${Date.now()}.jpg`, { type: 'image/jpeg' }));
      if (room <= 1) onClose();
    } catch { setError('The photo could not be taken. Close the camera and try again.'); }
    setTaking(false);
  }

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={title} className="fixed inset-0 z-[60] flex flex-col bg-ink text-white" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
      <div className="flex items-center justify-between gap-3 p-4">
        <p className="font-display text-lg">{title}</p>
        <button type="button" autoFocus className="rounded-full border border-white/40 px-4 py-1.5 text-sm font-semibold" onClick={onClose}>{taken ? 'Done' : 'Close'}</button>
      </div>
      <div className="relative min-h-0 flex-1">
        {error ? <p role="alert" className="m-4 rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p> : <video ref={video} playsInline muted className="h-full w-full object-contain" />}
        {!ready && !error && <p className="absolute inset-0 grid place-items-center text-sm">Starting camera…</p>}
      </div>
      <div className="flex flex-col items-center gap-2 p-4 pb-8">
        <p className="text-sm text-white/80" aria-live="polite">{taken ? `${taken} taken, ${room} more possible` : room > 1 ? `Take up to ${room} photos` : 'Take 1 photo'}</p>
        <button type="button" aria-label="Take photo" disabled={!ready || taking || error !== null} onClick={() => { void take(); }} className="h-16 w-16 rounded-full border-4 border-white bg-white/90 ring-2 ring-inset ring-ink disabled:opacity-40" />
      </div>
    </div>, document.body);
}

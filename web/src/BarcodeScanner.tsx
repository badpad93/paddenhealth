import React, { useEffect, useRef, useState } from 'react';
import { normalizeScan } from './barcode';

const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e'];

/** Can this browser open a camera at all? (Needs HTTPS or localhost.) */
export const cameraAvailable = () => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && (typeof window === 'undefined' || window.isSecureContext);

function cameraError(e: any): string {
  switch (e?.name) {
    case 'NotAllowedError': case 'SecurityError': return 'Camera access was blocked. Allow the camera for this site in your browser settings, or type the number instead.';
    case 'NotFoundError': case 'OverconstrainedError': return 'No camera was found on this device. Type the number instead.';
    case 'NotReadableError': return 'The camera is being used by another app. Close it and try again.';
    default: return `Could not start the camera${e?.message ? `: ${e.message}` : ''}. Type the number instead.`;
  }
}

/**
 * Live camera barcode reader. Uses the browser's built-in BarcodeDetector where it exists (Chrome on Android),
 * otherwise loads the ZXing decoder on demand (iPhone Safari, desktop browsers). Video never leaves the device.
 */
export function BarcodeScanner({ onDetected, onClose }: { onDetected: (code: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [status, setStatus] = useState('Starting camera…');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false, stream: MediaStream | null = null, timer: any = null, zxing: { stop(): void } | null = null;
    const stop = () => { stopped = true; clearTimeout(timer); zxing?.stop(); stream?.getTracks().forEach((t) => t.stop()); };
    const found = (raw: string, format: string) => {
      const code = normalizeScan(raw, format);
      if (!code || stopped) return false;
      stop();
      navigator.vibrate?.(80);
      onDetected(code);
      return true;
    };
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
        if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
        const v = video.current!;
        const Native = (window as any).BarcodeDetector;
        const supported: string[] = Native ? await Native.getSupportedFormats().catch(() => []) : [];
        if (Native && FORMATS.some((f) => supported.includes(f))) {
          v.srcObject = stream; await v.play();
          const detector = new Native({ formats: FORMATS.filter((f) => supported.includes(f)) });
          setStatus('Point the camera at the barcode.');
          const tick = async () => {
            if (stopped) return;
            try { for (const b of await detector.detect(v)) if (found(b.rawValue, b.format)) return; } catch { /* frame not ready */ }
            timer = setTimeout(tick, 150);
          };
          tick();
        } else {
          const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([import('@zxing/browser'), import('@zxing/library')]);
          if (stopped) return;
          const names: Record<number, string> = { [BarcodeFormat.EAN_13]: 'ean_13', [BarcodeFormat.EAN_8]: 'ean_8', [BarcodeFormat.UPC_A]: 'upc_a', [BarcodeFormat.UPC_E]: 'upc_e' };
          const hints = new Map<any, any>([[DecodeHintType.POSSIBLE_FORMATS, Object.keys(names).map(Number)], [DecodeHintType.TRY_HARDER, true]]);
          const reader = new BrowserMultiFormatReader(hints, { delayBetweenScanAttempts: 150 });
          setStatus('Point the camera at the barcode.');
          zxing = await reader.decodeFromStream(stream, v, (result) => { if (result) found(result.getText(), names[result.getBarcodeFormat()] ?? 'other'); });
          if (stopped) zxing.stop();
        }
      } catch (e) { if (!stopped) { setError(cameraError(e)); stop(); } }
    })();
    return stop;
  }, []);

  return (
    <div className="scanner">
      {!error && <div className="scanner-view"><video ref={video} muted playsInline aria-label="Camera preview" /><div className="scanner-guide" /></div>}
      <p className="small" role="status">{error ?? status}</p>
      <button type="button" onClick={onClose}>{error ? 'Close' : 'Cancel'}</button>
    </div>
  );
}

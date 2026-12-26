import type { GraphicsQuality } from './types';

/**
 * Detects touch-first mobile/tablet environments (Android Chrome, iOS Safari, Termux WebView, etc.)
 * safely across browser and Node/Vitest SSR contexts.
 */
export function isMobileOrTouchDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  const ua = navigator.userAgent || '';
  const mobileUa = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
  const coarsePointer =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const touchPoints = typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 0;
  const narrowViewport = window.innerWidth > 0 && Math.min(window.innerWidth, window.innerHeight) <= 900;
  return mobileUa || (coarsePointer && touchPoints) || (touchPoints && narrowViewport);
}

/**
 * Mobile GPUs (Adreno / Mali / Apple mobile) deliver smoother 60 FPS thermals at 'medium'
 * by default while preserving dynamic combat lighting & selective bloom. Users can still
 * switch freely to 'ultra' or 'low' in Settings.
 */
export function getRecommendedDefaultQuality(): GraphicsQuality {
  return isMobileOrTouchDevice() ? 'medium' : 'ultra';
}

/**
 * Caps devicePixelRatio on high-DPI mobile screens (often 2.75x–3.5x) so WebGL fillrate
 * stays crisp without burning mobile GPU memory or battery.
 */
export function getRecommendedPixelRatioCap(
  quality: GraphicsQuality,
  isMobile = isMobileOrTouchDevice(),
): number {
  if (isMobile) {
    if (quality === 'low') return 1.0;
    if (quality === 'medium') return 1.25;
    return 1.5;
  }
  if (quality === 'low') return 1.0;
  if (quality === 'medium') return 1.5;
  return 2.0;
}

/**
 * Checks whether the current browser supports canvas stream + MediaRecorder WebM capture.
 */
export function supportsWebMExport(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (typeof MediaRecorder === 'undefined') return false;
  const canvas = document.createElement('canvas');
  return typeof (canvas as HTMLCanvasElement & { captureStream?: unknown }).captureStream === 'function';
}

/**
 * Best-effort fullscreen toggle with optional Android landscape lock during 3D battles.
 */
export async function toggleFullscreenMobile(lockLandscape = false): Promise<boolean> {
  if (typeof document === 'undefined') return false;
  const doc = document as Document & {
    webkitFullscreenElement?: Element | null;
    webkitExitFullscreen?: () => Promise<void> | void;
  };
  const root = document.documentElement as HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void;
  };

  const active = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
  try {
    if (!active) {
      if (root.requestFullscreen) {
        await root.requestFullscreen();
      } else if (root.webkitRequestFullscreen) {
        await root.webkitRequestFullscreen();
      }
      if (lockLandscape && isMobileOrTouchDevice()) {
        const orientation = screen.orientation as ScreenOrientation & {
          lock?: (mode: string) => Promise<void>;
        };
        if (orientation && typeof orientation.lock === 'function') {
          await orientation.lock('landscape').catch(() => {});
        }
      }
      return true;
    } else {
      if (doc.exitFullscreen) {
        await doc.exitFullscreen();
      } else if (doc.webkitExitFullscreen) {
        await doc.webkitExitFullscreen();
      }
      const orientation = screen.orientation as ScreenOrientation & {
        unlock?: () => void;
      };
      if (orientation && typeof orientation.unlock === 'function') {
        try {
          orientation.unlock();
        } catch {
          // Ignore unsupported unlock
        }
      }
      return false;
    }
  } catch {
    return active;
  }
}

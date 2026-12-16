import { useContext, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { MonitorsContext } from '@/contexts/MonitorsContext';
import { useAppContext } from '@/hooks/useAppContext';
import { useSystemCursorStatus } from '@/hooks/useSystemCursor';
import { cursorEffects } from '@/lib/cursorEffects';
import type { CursorImage } from '@/lib/cursorEffects/scene';
import { portalContainer } from '@/lib/portalContainer';
import { setPowerMode } from '@/lib/powerMode';
import { getSystemCursorBridge } from '@/lib/systemCursor';
import { ScreenLayer } from '@/components/desktop/MonitorsProvider';
import { useCursorEffectTint } from '@/components/desktop/useCursorEffectTint';
import { useReducedMotion } from '@/shared/reducedMotion';
import { screenRect } from '@/lib/monitors';

/** The pointer's own arrow, for Mouse Trails to copy; null until it's known, or outside the shell. */
function useCursorImage(wanted: boolean, zoom: number): CursorImage | null {
  const status = useSystemCursorStatus();
  const theme = status.data?.theme;
  // As it's drawn: the chosen size, times the zoom where it grows with it
  // (rounded as electron/cursor.mts rounds it).
  const size = status.data
    ? status.data.followsZoom ? Math.round(status.data.size * zoom) : status.data.size
    : undefined;
  const { data } = useQuery({
    queryKey: ['cursor', 'effect-image', theme, size],
    queryFn: async () => {
      const bridge = getSystemCursorBridge();
      if (!bridge || !theme || !size) return null;
      const arrow = (await bridge.preview(theme, size)).find((p) => p.role === 'default');
      if (!arrow) return null;
      const pixels = new Uint8ClampedArray(arrow.rgba.length);
      pixels.set(arrow.rgba);
      const bitmap = await createImageBitmap(new ImageData(pixels, arrow.width, arrow.height));
      return { bitmap, hotX: arrow.hotX, hotY: arrow.hotY };
    },
    enabled: wanted && !!theme && !!size,
    staleTime: Infinity,
    retry: false,
  });
  return useMemo(() => {
    if (!data || !size) return null;
    const { bitmap, hotX, hotY } = data;
    // The pointer is drawn `size` device-independent pixels big whatever the
    // interface zoom; this layer's pixels are zoomed ones.
    const scale = size / Math.max(bitmap.width, bitmap.height, 1) / zoom;
    return { source: bitmap, width: bitmap.width * scale, height: bitmap.height * scale, hotX: hotX * scale, hotY: hotY * scale };
  }, [data, size, zoom]);
}

/**
 * The layer cursor effects draw on (src/lib/cursorEffects): over the whole
 * screen, above everything, taking no input. Feeds the engine the user's
 * choices, the screen's size, and whether the system asks for less motion,
 * and switches power mode (src/lib/powerMode.ts), whose sparks it draws,
 * and din-shell's Shake to find the pointer.
 * It's in the desktop's layer, not <body>, so it stays on top while that
 * layer is a modal dialog for something fullscreen on another monitor.
 */
export function CursorEffectsLayer() {
  const { config } = useAppContext();
  const layout = useContext(MonitorsContext);
  const host = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const cursor = useCursorImage(config.cursorTrail === 'mouse-trails', config.zoomLevel / 100);

  useEffect(() => {
    const el = host.current;
    return el ? cursorEffects.mount(el) : undefined;
  }, []);

  useEffect(() => {
    cursorEffects.setEnabled(!reduced);
  }, [reduced]);

  useEffect(() => {
    cursorEffects.setSettings({
      trail: config.cursorTrail,
      click: config.cursorClick,
      showMouse: config.cursorShowMouse,
      firePaint: config.cursorFirePaint,
      water: config.cursorWater,
    });
  }, [config.cursorTrail, config.cursorClick, config.cursorShowMouse, config.cursorFirePaint, config.cursorWater]);

  useEffect(() => {
    setPowerMode(config.powerMode && !reduced, config.powerModeShake);
  }, [config.powerMode, config.powerModeShake, reduced]);

  useEffect(() => {
    cursorEffects.setCursorImage(cursor);
  }, [cursor]);

  // din-shell draws the pointer, so it's the one to make it big.
  const shakeToFind = config.cursorShakeToFind && !reduced;
  useEffect(() => {
    void getSystemCursorBridge()?.setShakeToFind(shakeToFind).catch(() => {});
  }, [shakeToFind]);

  const tint = useCursorEffectTint(config.cursorThemeColor);
  useEffect(() => {
    cursorEffects.setTint(tint);
  }, [tint]);

  // The screen's size: the effects are drawn there, never in the Assistant's area beyond it.
  const width = layout?.screen.width ?? screenRect().width;
  const height = layout?.screen.height ?? screenRect().height;
  useEffect(() => {
    cursorEffects.setViewport(width, height);
  }, [width, height]);

  return createPortal(
    <ScreenLayer ref={host} aria-hidden data-cursor-effects="" className="pointer-events-none z-[2147483000] overflow-hidden" style={{ contain: 'strict' }} />,
    portalContainer(),
  );
}

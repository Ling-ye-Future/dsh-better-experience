export function isPdfZoomWheelEvent(event: Pick<WheelEvent, 'ctrlKey' | 'metaKey'>): boolean {
  return Boolean(event.ctrlKey || event.metaKey);
}

export function pdfWheelZoomStep(event: Pick<WheelEvent, 'ctrlKey' | 'metaKey' | 'deltaY' | 'deltaX'>): number {
  if (!isPdfZoomWheelEvent(event)) return 0;
  const primary = Number.isFinite(event.deltaY) && event.deltaY !== 0
    ? event.deltaY
    : (Number.isFinite(event.deltaX) && event.deltaX !== 0 ? event.deltaX : 0);
  if (primary === 0) return 0;
  return -Math.sign(primary);
}

export function pdfManualScale(scale: number, step: number): number {
  // Auto-fit can be outside the manual range. Never move in the opposite direction.
  if ((step < 0 && scale < 0.4) || (step > 0 && scale > 3.5)) return scale;
  return Math.min(3.5, Math.max(0.4, Number((scale + step * 0.15).toFixed(2))));
}

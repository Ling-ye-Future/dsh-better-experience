export function pdfWheelZoomStep(event: Pick<WheelEvent, 'ctrlKey' | 'deltaY'>): number {
  if (!event.ctrlKey || !Number.isFinite(event.deltaY) || event.deltaY === 0) return 0;
  return -Math.sign(event.deltaY);
}

export function pdfManualScale(scale: number, step: number): number {
  // Auto-fit can be outside the manual range. Never move in the opposite direction.
  if ((step < 0 && scale < 0.4) || (step > 0 && scale > 3.5)) return scale;
  return Math.min(3.5, Math.max(0.4, Number((scale + step * 0.15).toFixed(2))));
}

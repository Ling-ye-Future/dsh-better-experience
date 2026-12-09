import { useEffect, useState } from 'react';

/**
 * Pure window range computation for fixed/estimated row-height virtualization.
 * Shared across Git Diff, Git History, Git Changes, Automation Thread, and SSH Tree.
 */
export function computeVirtualRange({
  count,
  itemHeight,
  scrollTop,
  viewportHeight,
  overscan = 12,
  minVirtualCount = 80,
}) {
  const total = Math.max(0, Math.floor(count || 0));
  const rowH = Math.max(1, Number(itemHeight) || 22);
  if (total === 0) {
    return { start: 0, end: 0, padTop: 0, padBottom: 0, virtualized: false };
  }
  if (total < minVirtualCount || !Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return { start: 0, end: total, padTop: 0, padBottom: 0, virtualized: false };
  }
  const top = Math.max(0, Number(scrollTop) || 0);
  const firstVisible = Math.floor(top / rowH);
  const visibleCount = Math.ceil(viewportHeight / rowH);
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(total, firstVisible + visibleCount + overscan);
  return {
    start,
    end,
    padTop: start * rowH,
    padBottom: Math.max(0, (total - end) * rowH),
    virtualized: true,
  };
}

/**
 * Minimal React hook tracking a scrollable container's virtual window with rAF coalescing.
 */
export function useVirtualWindow({
  scrollRef,
  count,
  itemHeight = 22,
  overscan = 16,
  minVirtualCount = 80,
  fallbackViewportHeight = 640,
}) {
  const [metrics, setMetrics] = useState({ scrollTop: 0, viewportHeight: fallbackViewportHeight });

  useEffect(() => {
    const el = scrollRef?.current;
    if (!el || count < minVirtualCount) return undefined;

    let rafId = null;
    const sync = () => {
      rafId = null;
      const nextTop = el.scrollTop || 0;
      const nextHeight = el.clientHeight || fallbackViewportHeight;
      setMetrics(prev => (
        Math.abs(prev.scrollTop - nextTop) < itemHeight * 0.5 && prev.viewportHeight === nextHeight
          ? prev
          : { scrollTop: nextTop, viewportHeight: nextHeight }
      ));
    };

    sync();
    const onScroll = () => {
      if (rafId !== null) return;
      rafId = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(sync)
        : setTimeout(sync, 16);
    };

    el.addEventListener('scroll', onScroll, { passive: true });
    let ro = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(onScroll);
      ro.observe(el);
    }

    return () => {
      el.removeEventListener('scroll', onScroll);
      ro?.disconnect();
      if (rafId !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        else clearTimeout(rafId);
      }
    };
  }, [scrollRef, count, itemHeight, minVirtualCount, fallbackViewportHeight]);

  return computeVirtualRange({
    count,
    itemHeight,
    scrollTop: metrics.scrollTop,
    viewportHeight: metrics.viewportHeight,
    overscan,
    minVirtualCount,
  });
}

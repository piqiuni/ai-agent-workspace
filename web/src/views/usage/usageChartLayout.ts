import { useEffect, useRef, useState } from 'react';

// Measure the plot, since the same window can have different rail widths.
export function useChartSize(visible: boolean) {
  const plotRef = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ width: 1120, height: 300 });
  useEffect(() => {
    const node = plotRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const width = Math.round(entry.contentRect.width);
      const height = Math.round(entry.contentRect.height);
      if (width > 0 && height > 0) {
        setSize((prev) => prev.width === width && prev.height === height ? prev : { width, height });
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);
  return { plotRef, ...size };
}

export function chartColumns(count: number, plotWidth: number) {
  const stepX = plotWidth / Math.max(1, count);
  const barFillRatio = count <= 7 ? 0.72 : count <= 14 ? 0.7 : 0.68;
  const barW = Math.min(180, stepX * barFillRatio);
  const tickCount = Math.min(count, Math.max(1, Math.floor(plotWidth / 54)), 7);
  const ticks = new Set(Array.from({ length: tickCount }, (_, index) =>
    Math.round(index * (count - 1) / Math.max(1, tickCount - 1))));
  return { stepX, barFillRatio, barW, ticks };
}

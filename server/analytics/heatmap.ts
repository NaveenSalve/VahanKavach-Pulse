import type { HeatmapData, HeatmapFlowVector } from '../../src/types/api.ts';

export interface TrackPointInput {
  x: number;
  y: number;
  objectClass: string;
  trackId?: number;
  timestampSec?: number;
  isInterpolated?: boolean;
}

/**
 * Generates a normalized 2D Gaussian accumulation heatmap AND aspect-ratio-aware
 * directional flow vectors strictly from valid observed tracked coordinates.
 * Interpolated points are counted separately and NEVER accumulate into density.
 */
export function buildTrajectoryHeatmap(
  sessionId: string,
  points: TrackPointInput[],
  category: string,
  referenceFrameUrl: string | null,
  gridWidth = 64,
  gridHeight = 36,
  referenceWidth?: number,
  referenceHeight?: number
): HeatmapData {
  const categoryFiltered =
    !category || category === 'all'
      ? points
      : category === 'heavy'
      ? points.filter((p) => p.objectClass === 'bus' || p.objectClass === 'truck')
      : category === 'two_wheelers'
      ? points.filter((p) => p.objectClass === 'motorcycle' || p.objectClass === 'bicycle')
      : points.filter((p) => p.objectClass === category);

  const validAll = categoryFiltered.filter(
    (p) => Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1
  );

  const observed = validAll.filter((p) => !p.isInterpolated);
  const interpolatedCount = validAll.length - observed.length;

  const uniqueTracks = new Set<number>();
  for (const pt of observed) {
    if (pt.trackId !== undefined) uniqueTracks.add(pt.trackId);
  }

  // Keep Gaussian kernel isotropic in image space using the actual frame aspect ratio
  const safeW = referenceWidth && referenceWidth > 0 ? referenceWidth : gridWidth;
  const safeH = referenceHeight && referenceHeight > 0 ? referenceHeight : gridHeight;
  const cellScaleX = safeW / gridWidth;
  const cellScaleY = safeH / gridHeight;
  const avgCellPx = (cellScaleX + cellScaleY) / 2;

  const grid = new Array<number>(gridWidth * gridHeight).fill(0);
  const radius = 4;
  const sigma = 1.9;
  const twoSigmaSq = 2 * sigma * sigma;

  for (const pt of observed) {
    const gx = Math.round(pt.x * (gridWidth - 1));
    const gy = Math.round(pt.y * (gridHeight - 1));
    for (let dy = -radius; dy <= radius; dy++) {
      const ny = gy + dy;
      if (ny < 0 || ny >= gridHeight) continue;
      for (let dx = -radius; dx <= radius; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx >= gridWidth) continue;
        const isoDx = (dx * cellScaleX) / avgCellPx;
        const isoDy = (dy * cellScaleY) / avgCellPx;
        const distSq = isoDx * isoDx + isoDy * isoDy;
        grid[ny * gridWidth + nx] += Math.exp(-distSq / twoSigmaSq);
      }
    }
  }

  let maxValue = 0;
  for (const v of grid) {
    if (v > maxValue) maxValue = v;
  }

  // Compute dominant movement flow vectors on a coarse 12x7 grid from observed same-track sequences
  const flowCols = 12;
  const flowRows = 7;
  const cellSums = new Map<string, { gx: number; gy: number; dx: number; dy: number; count: number }>();
  const byTrack = new Map<number, TrackPointInput[]>();
  for (const pt of observed) {
    if (pt.trackId === undefined || pt.timestampSec === undefined) continue;
    const arr = byTrack.get(pt.trackId) || [];
    arr.push(pt);
    byTrack.set(pt.trackId, arr);
  }

  const aspectW = safeW / Math.min(safeW, safeH);
  const aspectH = safeH / Math.min(safeW, safeH);

  for (const list of byTrack.values()) {
    list.sort((a, b) => (a.timestampSec || 0) - (b.timestampSec || 0));
    for (let i = 1; i < list.length; i++) {
      const p0 = list[i - 1];
      const p1 = list[i];
      const vx = (p1.x - p0.x) * aspectW;
      const vy = (p1.y - p0.y) * aspectH;
      const mag = Math.hypot(vx, vy);
      if (mag < 0.015 || mag > 0.45) continue;
      const cx = Math.min(flowCols - 1, Math.max(0, Math.floor(((p0.x + p1.x) / 2) * flowCols)));
      const cy = Math.min(flowRows - 1, Math.max(0, Math.floor(((p0.y + p1.y) / 2) * flowRows)));
      const key = `${cx}:${cy}`;
      const existing = cellSums.get(key) || { gx: cx, gy: cy, dx: 0, dy: 0, count: 0 };
      existing.dx += vx / mag;
      existing.dy += vy / mag;
      existing.count += 1;
      cellSums.set(key, existing);
    }
  }

  const flowVectors: HeatmapFlowVector[] = [];
  for (const c of cellSums.values()) {
    const mag = Math.hypot(c.dx, c.dy);
    if (mag < 0.2) continue;
    flowVectors.push({
      x: Number(((c.gx + 0.5) / flowCols).toFixed(4)),
      y: Number(((c.gy + 0.5) / flowRows).toFixed(4)),
      dx: Number((c.dx / mag).toFixed(3)),
      dy: Number((c.dy / mag).toFixed(3)),
      count: c.count,
    });
  }

  const normalized = maxValue > 0 ? grid.map((v) => Number((v / maxValue).toFixed(4))) : grid;

  return {
    sessionId,
    category: category || 'all',
    gridWidth,
    gridHeight,
    maxValue: Number(maxValue.toFixed(3)),
    pointCount: observed.length,
    observedPointCount: observed.length,
    interpolatedPointCount: interpolatedCount,
    trackCount: uniqueTracks.size,
    values: normalized,
    flowVectors,
    referenceFrameUrl,
    referenceWidth,
    referenceHeight,
  };
}

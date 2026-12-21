import { CLOSED_DEFECT_STATUSES, OPEN_DEFECT_STATUSES, type Defect, type DefectStats, type DefectTrendPoint } from '@osmium/types';

const DAY_MS = 86_400_000;

export function isOpenDefect(defect: Pick<Defect, 'status'>): boolean {
  return OPEN_DEFECT_STATUSES.includes(defect.status);
}

export function isClosedDefect(defect: Pick<Defect, 'status'>): boolean {
  return CLOSED_DEFECT_STATUSES.includes(defect.status);
}

/** Daily defect trend for the trailing `days` days (UTC days, oldest first). */
export function defectTrendPoints(defects: Defect[], days = 30, now: Date = new Date()): DefectTrendPoint[] {
  const count = Math.max(1, Math.min(365, Math.floor(days)));
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const points: DefectTrendPoint[] = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const dayStart = todayUtc - i * DAY_MS;
    const dayEnd = dayStart + DAY_MS;
    const date = new Date(dayStart).toISOString().slice(0, 10);
    let opened = 0;
    let closed = 0;
    let open = 0;
    for (const defect of defects) {
      const created = Date.parse(defect.createdAt);
      const closedAt = defect.closedAt ? Date.parse(defect.closedAt) : null;
      if (created >= dayStart && created < dayEnd) opened += 1;
      if (closedAt !== null && closedAt >= dayStart && closedAt < dayEnd) closed += 1;
      if (created < dayEnd) {
        const closedAtEndOfDay = isClosedDefect(defect) && closedAt !== null && closedAt < dayEnd;
        if (!closedAtEndOfDay) open += 1;
      }
    }
    points.push({ date, opened, closed, open });
  }
  return points;
}

export function countBy<T>(items: T[], selector: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const key = selector(item);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

export function buildDefectStats(defects: Defect[], days = 30): DefectStats {
  const open = defects.filter(isOpenDefect);
  const closed = defects.filter(isClosedDefect);
  return {
    total: defects.length,
    open: open.length,
    closed: closed.length,
    criticalOpen: open.filter((defect) => defect.severity === 'critical' || defect.severity === 'blocker').length,
    byStatus: countBy(defects, (defect) => defect.status),
    bySeverity: countBy(defects, (defect) => defect.severity),
    byPriority: countBy(defects, (defect) => defect.priority),
    trend: defectTrendPoints(defects, days),
  };
}

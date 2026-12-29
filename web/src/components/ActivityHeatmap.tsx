import { useMemo } from 'react';

export interface ActivityHeatmapCell {
  dateKey: string;
  count: number;
  level?: 0 | 1 | 2 | 3 | 4;
  category?: string | null;
  label?: string;
  tooltip: string;
  active?: boolean;
}

export interface ActivityHeatmapLegendItem {
  key: string;
  label: string;
  swatchClass: string;
}

export interface ActivityHeatmapProps {
  title: string;
  subtitle?: string;
  cells: readonly ActivityHeatmapCell[];
  endDateKey?: string;
  weeks?: number;
  mode?: 'intensity' | 'category';
  legend?: readonly ActivityHeatmapLegendItem[];
  activeCategory?: string | null;
  onSelectCategory?: (category: string | null) => void;
  allCategoriesLabel?: string;
  onSelectDate?: (dateKey: string, cell: ActivityHeatmapCell | null) => void;
  lessLabel?: string;
  moreLabel?: string;
  weekdayLabels?: readonly [string, string, string];
  emptyLabel?: string;
  testId?: string;
  ariaLabel?: string;
}

const DAY_MS = 86_400_000;

function parseDateKeyUtc(dateKey: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return Date.UTC(2026, 0, 1);
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function formatDateKeyUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function isoWeekdayIndex(ms: number): number {
  const day = new Date(ms).getUTCDay();
  return day === 0 ? 6 : day - 1; // Mon = 0 .. Sun = 6
}

export function computeHeatmapLevel(value: number, maxValue: number): 0 | 1 | 2 | 3 | 4 {
  if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(maxValue) || maxValue <= 0) {
    return 0;
  }
  const ratio = value / maxValue;
  if (ratio >= 0.75) return 4;
  if (ratio >= 0.45) return 3;
  if (ratio >= 0.2) return 2;
  return 1;
}

export interface HeatmapWeekColumn {
  weekStartKey: string;
  monthLabel: string | null;
  days: Array<{
    dateKey: string;
    cell: ActivityHeatmapCell | null;
    level: 0 | 1 | 2 | 3 | 4;
    isFuture: boolean;
  }>;
}

export function buildHeatmapGrid(
  cells: readonly ActivityHeatmapCell[],
  options: { endDateKey?: string; weeks?: number } = {},
): { columns: HeatmapWeekColumn[]; maxCount: number } {
  const byDate = new Map<string, ActivityHeatmapCell>();
  let maxCount = 0;
  let latestKey = '';
  for (const cell of cells) {
    byDate.set(cell.dateKey, cell);
    if (cell.count > maxCount) maxCount = cell.count;
    if (!latestKey || cell.dateKey > latestKey) latestKey = cell.dateKey;
  }

  const endKey = options.endDateKey || latestKey || formatDateKeyUtc(Date.now());
  const endMs = parseDateKeyUtc(endKey);
  const weeks = Math.max(4, Math.min(53, Math.round(options.weeks ?? 12)));
  const endDow = isoWeekdayIndex(endMs);
  const startMondayMs = endMs - (endDow + (weeks - 1) * 7) * DAY_MS;

  const columns: HeatmapWeekColumn[] = [];
  let prevMonth = '';
  let lastLabeledCol = -10;
  for (let w = 0; w < weeks; w += 1) {
    const weekStartMs = startMondayMs + w * 7 * DAY_MS;
    const weekStartKey = formatDateKeyUtc(weekStartMs);
    const month = weekStartKey.slice(0, 7);
    let monthLabel: string | null = null;
    if (month !== prevMonth) {
      if (w - lastLabeledCol >= 2) {
        monthLabel = month.slice(5);
        lastLabeledCol = w;
      }
      prevMonth = month;
    }

    const days: HeatmapWeekColumn['days'] = [];
    for (let d = 0; d < 7; d += 1) {
      const dayMs = weekStartMs + d * DAY_MS;
      const dateKey = formatDateKeyUtc(dayMs);
      const cell = byDate.get(dateKey) ?? null;
      const level = cell
        ? (cell.level ?? computeHeatmapLevel(cell.count, maxCount))
        : 0;
      days.push({
        dateKey,
        cell,
        level,
        isFuture: dayMs > endMs,
      });
    }
    columns.push({ weekStartKey, monthLabel, days });
  }
  return { columns, maxCount };
}

/**
 * Reusable GitHub-style 7-row daily activity heatmap.
 * Supports numeric intensity coloring (e.g. daily Token volume) and categorical
 * coloring with legend filtering (e.g. daily Recap work categories).
 */
export function ActivityHeatmap({
  title,
  subtitle,
  cells,
  endDateKey,
  weeks = 16,
  mode = 'intensity',
  legend = [],
  activeCategory = null,
  onSelectCategory,
  allCategoriesLabel = 'All',
  onSelectDate,
  lessLabel = 'Less',
  moreLabel = 'More',
  weekdayLabels = ['Mon', 'Wed', 'Fri'],
  emptyLabel,
  testId = 'activity-heatmap',
  ariaLabel,
}: ActivityHeatmapProps) {
  const { columns } = useMemo(
    () => buildHeatmapGrid(cells, { endDateKey, weeks }),
    [cells, endDateKey, weeks],
  );
  const hasData = cells.some((cell) => cell.count > 0 || Boolean(cell.category));

  return (
    <section
      className="activity-heatmap"
      data-testid={testId}
      data-heatmap-mode={mode}
      aria-label={ariaLabel ?? title}
    >
      <div className="activity-heatmap__head">
        <div className="activity-heatmap__copy">
          <h3 className="activity-heatmap__title">{title}</h3>
          {subtitle ? <p className="activity-heatmap__subtitle">{subtitle}</p> : null}
        </div>

        <div className="activity-heatmap__legend" role="group" aria-label={title}>
          {mode === 'category' && legend.length > 0 ? (
            <>
              {onSelectCategory ? (
                <button
                  type="button"
                  className={`activity-heatmap__legend-btn${!activeCategory ? ' is-active' : ''}`}
                  aria-pressed={!activeCategory}
                  data-heatmap-category-filter=""
                  onClick={() => onSelectCategory(null)}
                >
                  {allCategoriesLabel}
                </button>
              ) : null}
              {legend.map((item) => {
                const selected = activeCategory === item.key;
                if (onSelectCategory) {
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={`activity-heatmap__legend-btn${selected ? ' is-active' : ''}`}
                      aria-pressed={selected}
                      data-heatmap-category-filter={item.key}
                      onClick={() => onSelectCategory(selected ? null : item.key)}
                    >
                      <span className={`activity-heatmap__swatch ${item.swatchClass}`} aria-hidden="true" />
                      <span>{item.label}</span>
                    </button>
                  );
                }
                return (
                  <span key={item.key} className="activity-heatmap__legend-item">
                    <span className={`activity-heatmap__swatch ${item.swatchClass}`} aria-hidden="true" />
                    <span>{item.label}</span>
                  </span>
                );
              })}
            </>
          ) : (
            <div className="activity-heatmap__scale" aria-hidden="true">
              <span>{lessLabel}</span>
              {([0, 1, 2, 3, 4] as const).map((lv) => (
                <span key={lv} className={`activity-heatmap__swatch activity-heatmap__cell--l${lv}`} />
              ))}
              <span>{moreLabel}</span>
            </div>
          )}
        </div>
      </div>

      {!hasData && emptyLabel ? (
        <p className="activity-heatmap__empty" data-testid={`${testId}-empty`}>
          {emptyLabel}
        </p>
      ) : null}

      <div className="activity-heatmap__scroll">
        <div className="activity-heatmap__body">
          <div className="activity-heatmap__weekdays" aria-hidden="true">
            <span className="activity-heatmap__month-spacer" />
            <span>{weekdayLabels[0]}</span>
            <span />
            <span>{weekdayLabels[1]}</span>
            <span />
            <span>{weekdayLabels[2]}</span>
            <span />
            <span />
          </div>

          <div
            className="activity-heatmap__weeks"
            role="grid"
            aria-label={ariaLabel ?? title}
          >
            {columns.map((col) => (
              <div key={col.weekStartKey} className="activity-heatmap__col" role="row">
                <span className="activity-heatmap__month" aria-hidden="true">
                  {col.monthLabel ?? ''}
                </span>
                {col.days.map((day) => {
                  const category = day.cell?.category ?? null;
                  const dimmed =
                    mode === 'category' &&
                    Boolean(activeCategory) &&
                    category !== activeCategory;
                  const colorClass =
                    mode === 'category' && category
                      ? `activity-heatmap__cell--cat-${category}`
                      : `activity-heatmap__cell--l${day.level}`;
                  const classes = [
                    'activity-heatmap__cell',
                    colorClass,
                    day.isFuture ? 'is-future' : '',
                    dimmed ? 'is-dimmed' : '',
                    day.cell?.active ? 'is-active' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');
                  const tooltip = day.cell?.tooltip ?? day.dateKey;

                  if (onSelectDate && !day.isFuture) {
                    return (
                      <button
                        key={day.dateKey}
                        type="button"
                        role="gridcell"
                        className={classes}
                        title={tooltip}
                        aria-label={tooltip}
                        aria-current={day.cell?.active ? 'date' : undefined}
                        data-heatmap-date={day.dateKey}
                        data-heatmap-level={String(day.level)}
                        data-heatmap-category={category ?? ''}
                        onClick={() => onSelectDate(day.dateKey, day.cell)}
                      />
                    );
                  }
                  return (
                    <span
                      key={day.dateKey}
                      role="gridcell"
                      className={classes}
                      title={tooltip}
                      aria-label={tooltip}
                      data-heatmap-date={day.dateKey}
                      data-heatmap-level={String(day.level)}
                      data-heatmap-category={category ?? ''}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

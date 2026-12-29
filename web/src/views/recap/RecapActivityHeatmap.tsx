import { useMemo, useState } from 'react';
import {
  ActivityHeatmap,
  type ActivityHeatmapCell,
  type ActivityHeatmapLegendItem,
} from '../../components/ActivityHeatmap';
import { useT } from '../../i18n/store';
import '../../i18n/recapCatalogs';
import type { RecapDocumentRecord } from '../../lib/api/recap';
import { classifyRecapWorkCategory, type RecapWorkCategory } from './recapWorkCategory';

export interface RecapActivityHeatmapProps {
  documents: readonly RecapDocumentRecord[];
  selectedDateKey: string;
  onSelectDate: (dateKey: string) => void;
  endDateKey?: string;
}

const CATEGORY_ORDER: readonly RecapWorkCategory[] = ['coding', 'writing', 'data'];

export function RecapActivityHeatmap({
  documents,
  selectedDateKey,
  onSelectDate,
  endDateKey,
}: RecapActivityHeatmapProps) {
  const { t } = useT();
  const [activeCategory, setActiveCategory] = useState<string | null>(null);

  const categoryLabels = useMemo<Record<RecapWorkCategory, string>>(
    () => ({
      coding: t('recap.heatmap.catCoding'),
      writing: t('recap.heatmap.catWriting'),
      data: t('recap.heatmap.catData'),
    }),
    [t],
  );

  const legend = useMemo<ActivityHeatmapLegendItem[]>(
    () =>
      CATEGORY_ORDER.map((cat) => ({
        key: cat,
        label: categoryLabels[cat],
        swatchClass: `activity-heatmap__cell--cat-${cat}`,
      })),
    [categoryLabels],
  );

  const cells = useMemo<ActivityHeatmapCell[]>(() => {
    const dailyDocs = documents.filter((doc) => doc.periodKind === 'daily');
    return dailyDocs.map((doc) => {
      const category = classifyRecapWorkCategory(doc);
      const catLabel = category ? categoryLabels[category] : t('recap.view.statusMissing');
      const count = doc.coverage?.breakdown?.totalSessions ?? (category ? 1 : 0);
      return {
        dateKey: doc.periodKey,
        count: Math.max(category ? 1 : 0, count),
        level: doc.status === 'ready' ? 3 : doc.status === 'partial' ? 2 : 0,
        category,
        label: catLabel,
        active: doc.periodKey === selectedDateKey,
        tooltip: `${doc.periodKey} · ${catLabel} · ${t('recap.scope.hostCount', { count })}`,
      };
    });
  }, [categoryLabels, documents, selectedDateKey, t]);

  return (
    <ActivityHeatmap
      title={t('recap.heatmap.title')}
      subtitle={t('recap.heatmap.subtitle')}
      cells={cells}
      endDateKey={endDateKey ?? selectedDateKey}
      weeks={26}
      mode="category"
      legend={legend}
      activeCategory={activeCategory}
      onSelectCategory={setActiveCategory}
      allCategoriesLabel={t('recap.heatmap.catAll')}
      weekdayLabels={[
        t('recap.heatmap.mon'),
        t('recap.heatmap.wed'),
        t('recap.heatmap.fri'),
      ]}
      emptyLabel={t('recap.heatmap.empty')}
      onSelectDate={(dateKey) => onSelectDate(dateKey)}
      testId="recap-activity-heatmap"
    />
  );
}

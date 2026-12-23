import type { ScenarioId } from '../../domain/types';

export interface SessionInspectorSheetProps {
  readonly visible: boolean;
  readonly sessionId: string;
  readonly scenarioId: ScenarioId;
  readonly onNotice: (message: string | null) => void;
  readonly onClose: () => void;
}

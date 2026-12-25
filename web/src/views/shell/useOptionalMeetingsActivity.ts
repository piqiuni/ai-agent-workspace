import { useEffect } from 'react';
import { usePluginEcosystem } from '../../lib/pluginContributions';
import {
  MEETINGS_PLUGIN_ID,
  isPluginActivityPinned,
  isPluginEnabled,
  loadPluginActivityPinPrefs,
} from '../../lib/pluginPrefs';
import {
  DEFAULT_ACTIVITY_ID,
  syncMeetingsActivityRegistration,
  type ActivityId,
} from './activityRegistry';

/**
 * Synchronizes the optional Meetings plugin's Activity Bar registration with
 * local per-user enablement and pin preferences, and falls back to `sessions`
 * whenever `meetings` is active while the plugin is disabled.
 */
export function useOptionalMeetingsActivity(
  userId: string,
  activeActivity: ActivityId,
  setActiveActivity: (next: ActivityId) => void,
): boolean {
  const { enabledPrefs } = usePluginEcosystem();
  const meetingsEnabled = isPluginEnabled(enabledPrefs, MEETINGS_PLUGIN_ID);

  useEffect(() => {
    const pinned = isPluginActivityPinned(
      loadPluginActivityPinPrefs(userId),
      MEETINGS_PLUGIN_ID,
    );
    syncMeetingsActivityRegistration(meetingsEnabled, pinned);
  }, [meetingsEnabled, userId]);

  useEffect(() => {
    if (activeActivity === MEETINGS_PLUGIN_ID && !meetingsEnabled) {
      setActiveActivity(DEFAULT_ACTIVITY_ID);
    }
  }, [activeActivity, meetingsEnabled, setActiveActivity]);

  return meetingsEnabled;
}

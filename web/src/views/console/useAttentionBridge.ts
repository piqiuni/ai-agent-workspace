import { useEffect, useState } from 'react';
import {
  attentionBadgeCount,
  loadAttentionMuted,
} from '../../lib/attention';
import { desktopBridge, type AttentionSnapshot } from '../../lib/desktop';

export function useAttentionBridge() {
  const [attention, setAttention] = useState<AttentionSnapshot | null>(null);

  // Native tray attention is detected by the Rust worker; this only mirrors the
  // counts into the badge and re-applies the per-device mute preference.
  useEffect(() => {
    let unsubscribe: (() => void) | null = null;
    let closed = false;
    void desktopBridge
      .serveAttention((snapshot) => setAttention(snapshot))
      .then((unlisten) => {
        if (closed) unlisten();
        else unsubscribe = unlisten;
      });
    // Recover the badge if the webview was hidden or reloaded while the worker
    // published an event we could not receive.
    void desktopBridge.attentionSnapshot().then((snapshot) => {
      if (snapshot && !closed) {
        // Never overwrite an event that already arrived after this read.
        setAttention((current) => current ?? snapshot);
      }
    });
    void desktopBridge.setAttentionMuted(loadAttentionMuted());
    return () => {
      closed = true;
      unsubscribe?.();
    };
  }, []);

  return {
    attention,
    setAttention,
    attentionCount: attentionBadgeCount(attention),
  };
}

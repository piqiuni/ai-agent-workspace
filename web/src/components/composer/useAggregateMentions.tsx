import * as React from 'react';
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { Calendar, NotebookPen, Server } from 'lucide-react';
import type { MessageKey } from '../../i18n/types';
import type { CitationDraft } from './ComposerPickers';
import {
  buildAggregateMentionCandidates,
  consumePendingChatCitations,
  listAggregateMentions,
  resolveAggregateMention,
  subscribePendingChatCitations,
  type AggregateMentionCandidate,
  type AggregateMentionKind,
} from './AggregateMentionHelpers';

export function AggregateKindIcon({ kind }: { kind: AggregateMentionKind }) {
  if (kind === 'host') return <Server size={12} aria-hidden="true" />;
  if (kind === 'date') return <Calendar size={12} aria-hidden="true" />;
  return <NotebookPen size={12} aria-hidden="true" />;
}

export interface UseAggregateMentionsOptions {
  pickerOpen: boolean;
  query: string;
  setCitations: Dispatch<SetStateAction<CitationDraft[]>>;
  setMentionBusyKey: (key: string) => void;
  setMentionError: (msg: string) => void;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

export function useAggregateMentions({
  pickerOpen,
  query,
  setCitations,
  setMentionBusyKey,
  setMentionError,
  t,
}: UseAggregateMentionsOptions): {
  candidates: AggregateMentionCandidate[];
  resolveCandidate: (candidate: AggregateMentionCandidate) => Promise<void>;
} {
  const [remote, setRemote] = useState<AggregateMentionCandidate[]>([]);
  const [todayDateKey, setTodayDateKey] = useState<string | undefined>(undefined);
  const [timeZone, setTimeZone] = useState<string>('UTC');

  useEffect(() => {
    const drain = () => {
      const queued = consumePendingChatCitations();
      if (queued.length === 0) return;
      setCitations((current) => {
        const next = [...current];
        for (const item of queued) {
          if (next.some((entry) => entry.identityKey === item.identityKey)) continue;
          next.push(item);
        }
        return next;
      });
    };
    drain();
    return subscribePendingChatCitations(drain);
  }, [setCitations]);

  useEffect(() => {
    if (!pickerOpen) return;
    let active = true;
    void listAggregateMentions({ query, limit: 40 })
      .then((res) => {
        if (!active) return;
        setRemote(res.candidates);
        setTodayDateKey(res.todayDateKey);
        setTimeZone(res.timeZone);
      })
      .catch(() => {
        if (!active) return;
        setRemote([]);
      });
    return () => {
      active = false;
    };
  }, [pickerOpen, query]);

  const candidates = pickerOpen
    ? buildAggregateMentionCandidates({ query, remoteCandidates: remote, todayDateKey, timeZone, t })
    : [];

  const resolveCandidate = async (candidate: AggregateMentionCandidate) => {
    setMentionBusyKey(candidate.key);
    setMentionError('');
    try {
      const res = await resolveAggregateMention({
        kind: candidate.kind,
        ref: candidate.ref,
        ...(candidate.kind === 'date' && candidate.timeZone ? { timeZone: candidate.timeZone } : {}),
      });
      setCitations((current) =>
        current.some((entry) => entry.identityKey === res.citation.identityKey)
          ? current
          : [
              ...current,
              {
                identityKey: res.citation.identityKey,
                hostName: candidate.hostName ?? res.citation.source.hostName ?? null,
                citation: res.citation,
              },
            ],
      );
    } catch (cause) {
      const msg = cause instanceof Error && cause.message ? cause.message : t('composer.aggregate.resolveError');
      setMentionError(msg);
    } finally {
      setMentionBusyKey('');
    }
  };

  return { candidates, resolveCandidate };
}

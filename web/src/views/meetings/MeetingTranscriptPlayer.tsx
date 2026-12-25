import * as React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Volume2 } from 'lucide-react';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import { meetingAudioUrl, type MeetingDetailPublic } from '../../lib/api/meetings';

export interface MeetingTranscriptPlayerProps {
  meeting: MeetingDetailPublic;
  busy: boolean;
  onRenameSpeaker: (speakerId: string, label: string) => void | Promise<void>;
}

function formatMs(ms: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(ms) ? ms : 0));
  const totalSec = Math.floor(safe / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function MeetingTranscriptPlayer({
  meeting,
  busy,
  onRenameSpeaker,
}: MeetingTranscriptPlayerProps) {
  const { t } = useT();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [currentMs, setCurrentMs] = useState(0);
  const [filter, setFilter] = useState('');
  const [draftLabels, setDraftLabels] = useState<Record<string, string>>({});

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const speaker of meeting.speakers) {
      next[speaker.id] = speaker.label;
    }
    setDraftLabels(next);
  }, [meeting.id, meeting.speakers]);

  const speakerMap = useMemo(
    () => new Map(meeting.speakers.map((s) => [s.id, s])),
    [meeting.speakers],
  );

  const visibleSegments = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return meeting.segments;
    return meeting.segments.filter((seg) => {
      const speakerLabel = speakerMap.get(seg.speakerId)?.label ?? seg.speakerId;
      return (
        seg.text.toLowerCase().includes(needle) ||
        speakerLabel.toLowerCase().includes(needle)
      );
    });
  }, [filter, meeting.segments, speakerMap]);

  const activeSegmentId = useMemo(() => {
    const matched = meeting.segments.find((seg) => {
      const endMs = Math.max(seg.endMs, seg.startMs + 500);
      return seg.startMs <= currentMs && currentMs <= endMs;
    });
    return matched?.id ?? null;
  }, [currentMs, meeting.segments]);

  const handleSeek = (startMs: number) => {
    setCurrentMs(startMs);
    if (audioRef.current) {
      audioRef.current.currentTime = startMs / 1000;
      const playPromise = audioRef.current.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => undefined);
      }
    }
  };

  return (
    <section className="meetings-card" data-meeting-player="true">
      <div className="meetings-card-head">
        <div className="meetings-controls-row">
          <Volume2 size={16} aria-hidden="true" />
          <h3 className="meetings-card-title">{t('meetings.player.heading')}</h3>
        </div>
        <span className="meetings-muted">{t('meetings.player.jumpHint')}</span>
      </div>

      {meeting.hasAudio ? (
        <audio
          ref={audioRef}
          className="meetings-audio-player"
          controls
          preload="metadata"
          aria-label={t('meetings.player.audioLabel')}
          src={meeting.audioUrl ?? meetingAudioUrl(meeting.id)}
          data-meeting-audio="true"
          onTimeUpdate={(event) => {
            setCurrentMs(Math.round(event.currentTarget.currentTime * 1000));
          }}
        />
      ) : (
        <span className="meetings-muted">{t('meetings.player.noAudio')}</span>
      )}

      {meeting.speakers.length > 0 && (
        <div data-meeting-speakers="true">
          <span className="meetings-muted">{t('meetings.player.speakersHeading')}</span>
          <div className="meetings-speakers-grid">
            {meeting.speakers.map((speaker) => {
              const badgeTone = speaker.colorIndex % 4;
              const value = draftLabels[speaker.id] ?? speaker.label;
              const dirty = value.trim() !== speaker.label && value.trim().length > 0;
              return (
                <div key={speaker.id} className="meetings-speaker-editor">
                  <span
                    className={`meetings-speaker-badge${badgeTone > 0 ? ` meetings-speaker-badge--${badgeTone}` : ''}`}
                  >
                    {speaker.label}
                  </span>
                  <input
                    type="text"
                    className="meetings-input"
                    aria-label={t('meetings.player.speakerInputLabel', { id: speaker.id })}
                    value={value}
                    disabled={busy}
                    data-meeting-speaker-input={speaker.id}
                    onChange={(event) => {
                      const nextVal = event.target.value;
                      setDraftLabels((prev) => ({ ...prev, [speaker.id]: nextVal }));
                    }}
                  />
                  <button
                    type="button"
                    className="meetings-btn"
                    disabled={busy || !dirty}
                    data-meeting-speaker-save={speaker.id}
                    onClick={() => {
                      void onRenameSpeaker(speaker.id, value.trim());
                    }}
                  >
                    <Check size={13} aria-hidden="true" />
                    {t('meetings.player.saveSpeaker')}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {meeting.segments.length > 0 && (
        <input
          type="search"
          className="meetings-input"
          placeholder={t('meetings.player.filterPlaceholder')}
          aria-label={t('meetings.player.filterLabel')}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      )}

      {meeting.segments.length === 0 ? (
        <span className="meetings-muted">{t('meetings.player.empty')}</span>
      ) : (
        <div className="meetings-transcript-list" data-meeting-transcript="true">
          {visibleSegments.map((seg) => {
            const speaker = speakerMap.get(seg.speakerId);
            const badgeTone = (speaker?.colorIndex ?? 0) % 4;
            const isActive = activeSegmentId === seg.id;
            return (
              <button
                key={seg.id}
                type="button"
                className={`meetings-segment${isActive ? ' is-active' : ''}`}
                data-meeting-segment={seg.id}
                data-meeting-segment-active={isActive ? 'true' : 'false'}
                onClick={() => handleSeek(seg.startMs)}
              >
                <div className="meetings-segment-head">
                  <span>{formatMs(seg.startMs)}</span>
                  <span
                    className={`meetings-speaker-badge${badgeTone > 0 ? ` meetings-speaker-badge--${badgeTone}` : ''}`}
                  >
                    {speaker?.label ?? seg.speakerId}
                  </span>
                </div>
                <span>{seg.text}</span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

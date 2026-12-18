import * as React from 'react';
import { LoaderCircle, MonitorUp, X } from 'lucide-react';
import { desktopBridge } from '../../lib/desktop';
import { useT } from '../../i18n/store';
import '../../i18n/quickWindowCatalogs';
import type { QuickWindowCaptureAttachment } from './types';

interface NativeCapturePayload {
  mime: string;
  base64: string;
  width: number;
  height: number;
}

function base64ToFile(base64: string, mime: string, name: string): { file: File; dataUrl: string } {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const file = new File([bytes], name, { type: mime });
  return { file, dataUrl: `data:${mime};base64,${base64}` };
}

async function captureViaBrowserDisplayMedia(): Promise<QuickWindowCaptureAttachment> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getDisplayMedia !== 'function'
  ) {
    throw new Error('display-media-unavailable');
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { cursor: 'always' } as MediaTrackConstraints,
    audio: false,
  });
  try {
    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    await video.play();
    const rawW = video.videoWidth || 1280;
    const rawH = video.videoHeight || 720;
    const scale = rawW > 1280 ? 1280 / rawW : 1;
    const width = Math.max(1, Math.round(rawW * scale));
    const height = Math.max(1, Math.round(rawH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas-unavailable');
    ctx.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/png');
    const base64 = dataUrl.split(',')[1] ?? '';
    const name = `quick-screen-${Date.now()}.png`;
    const { file } = base64ToFile(base64, 'image/png', name);
    return {
      id: `cap-${Date.now().toString(36)}`,
      name,
      mime: 'image/png',
      dataUrl,
      width,
      height,
      file,
    };
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
}

export async function captureCurrentScreen(): Promise<QuickWindowCaptureAttachment> {
  if (desktopBridge.hasNativeShell) {
    const { invoke } = await import('@tauri-apps/api/core');
    const payload = await invoke<NativeCapturePayload>('capture_quick_window_screen');
    const name = `quick-screen-${Date.now()}.png`;
    const { file, dataUrl } = base64ToFile(payload.base64, payload.mime || 'image/png', name);
    return {
      id: `cap-${Date.now().toString(36)}`,
      name,
      mime: payload.mime || 'image/png',
      dataUrl,
      width: payload.width,
      height: payload.height,
      file,
    };
  }
  return captureViaBrowserDisplayMedia();
}

export interface QuickWindowScreenCaptureButtonProps {
  supported: boolean;
  disabled: boolean;
  capturing: boolean;
  onCapture: () => void;
}

export function QuickWindowScreenCaptureButton({
  supported,
  disabled,
  capturing,
  onCapture,
}: QuickWindowScreenCaptureButtonProps) {
  const { t } = useT();
  const title = !supported
    ? t('quickWindow.composer.captureUnsupportedProvider')
    : capturing
      ? t('quickWindow.composer.capturingScreen')
      : t('quickWindow.composer.captureScreen');

  return (
    <button
      type="button"
      className={`composer-chip quick-window__capture-btn${capturing ? ' is-active' : ''}`}
      aria-label={title}
      title={title}
      disabled={disabled || !supported || capturing}
      data-qw-capture-btn="true"
      onClick={onCapture}
    >
      {capturing ? (
        <LoaderCircle size={12} className="quick-compose__spinner" aria-hidden="true" />
      ) : (
        <MonitorUp size={12} aria-hidden="true" />
      )}
    </button>
  );
}

export function QuickWindowAttachmentStrip({
  attachments,
  onRemove,
}: {
  attachments: readonly QuickWindowCaptureAttachment[];
  onRemove: (id: string) => void;
}) {
  const { t } = useT();
  if (attachments.length === 0) return null;

  return (
    <div className="quick-window__attachments" data-qw-attachments="true">
      {attachments.map((item) => (
        <div key={item.id} className="quick-window__attachment-chip">
          <img
            src={item.dataUrl}
            alt={t('quickWindow.composer.captureLabel', {
              size: `${item.width}x${item.height}`,
            })}
            className="quick-window__attachment-thumb"
          />
          <span className="quick-window__attachment-meta">
            {`${item.width}×${item.height}`}
          </span>
          <button
            type="button"
            className="quick-window__attachment-remove"
            aria-label={t('quickWindow.composer.captureRemove')}
            title={t('quickWindow.composer.captureRemove')}
            onClick={() => onRemove(item.id)}
          >
            <X size={11} aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}

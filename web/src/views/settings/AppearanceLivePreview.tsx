import { MessageSquare, Sparkles } from 'lucide-react';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export function AppearanceLivePreview() {
  const { t } = useT();
  return (
    <div className="appearance-preview" data-testid="appearance-live-preview">
      <div className="appearance-preview__head">
        <span className="appearance-preview__title">{t('settings.appearance.previewTitle')}</span>
        <span className="appearance-preview__cta">
          <Sparkles size={11} aria-hidden="true" />
          <span>{t('settings.appearance.previewAction')}</span>
        </span>
      </div>
      <div className="appearance-preview__frame">
        <div className="appearance-preview__rail">
          <div className="appearance-preview__rail-row is-active">
            <MessageSquare size={11} aria-hidden="true" />
            <span>{t('settings.appearance.previewRailSample')}</span>
          </div>
          <div className="appearance-preview__rail-bar" />
          <div className="appearance-preview__rail-bar is-short" />
        </div>
        <div className="appearance-preview__chat">
          <div className="appearance-preview__msg appearance-preview__msg--user">
            {t('settings.appearance.previewChatPrompt')}
          </div>
          <div className="appearance-preview__msg appearance-preview__msg--assistant">
            {t('settings.appearance.previewChatReply')}
          </div>
        </div>
      </div>
    </div>
  );
}

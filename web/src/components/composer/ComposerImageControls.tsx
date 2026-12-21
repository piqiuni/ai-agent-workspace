import type { ChangeEventHandler, RefObject } from 'react';
import { ImagePlus } from 'lucide-react';
import { IconButton, Spinner } from '../ui';

export function ComposerImageFileInput({
  inputRef,
  accept,
  disabled,
  onChange,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  accept: string;
  disabled: boolean;
  onChange: ChangeEventHandler<HTMLInputElement>;
}) {
  return (
    <input
      ref={inputRef}
      className="visually-hidden"
      type="file"
      accept={accept}
      multiple
      disabled={disabled}
      onChange={onChange}
    />
  );
}

export function ComposerImageAttachButton({
  label,
  disabled,
  uploading,
  onClick,
}: {
  label: string;
  disabled: boolean;
  uploading: boolean;
  onClick: () => void;
}) {
  return (
    <>
      <IconButton icon={ImagePlus} label={label} disabled={disabled} onClick={onClick} />
      {uploading ? <Spinner /> : null}
    </>
  );
}

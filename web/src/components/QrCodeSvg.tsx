import { useMemo } from 'react';
import { buildQrSvgPath, encodeQrMatrix } from '../lib/qrSvg';

export interface QrCodeSvgProps {
  value: string;
  size?: number;
  label: string;
  className?: string;
}

/**
 * Pure SVG QR Code renderer. Always uses a high-contrast quiet zone so mobile
 * cameras scan reliably in both dark and light UI themes.
 */
export function QrCodeSvg({ value, size = 148, label, className = '' }: QrCodeSvgProps) {
  const rendered = useMemo(() => {
    try {
      const encoded = encodeQrMatrix(value);
      return buildQrSvgPath(encoded.modules, 2);
    } catch {
      return null;
    }
  }, [value]);

  if (!rendered) {
    return null;
  }

  return (
    <svg
      className={`qr-code-svg${className ? ` ${className}` : ''}`}
      width={size}
      height={size}
      viewBox={`0 0 ${rendered.viewBoxSize} ${rendered.viewBoxSize}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
      data-qr-code="true"
    >
      <rect width={rendered.viewBoxSize} height={rendered.viewBoxSize} fill="#ffffff" />
      <path d={rendered.path} fill="#111111" />
    </svg>
  );
}

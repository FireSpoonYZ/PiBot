import { memo, useMemo } from 'react';
import type * as React from 'react';
import { useText } from '../ui';
import { encodeQrMatrix } from './qrMatrix';

export { encodeQrMatrix };
export type { QrMatrix } from './qrMatrix';

export const QrSvg = memo(function QrSvg({ value, label }: { value: string; label: string }): React.JSX.Element {
  const t = useText();
  const qr = useMemo(() => {
    const matrix = encodeQrMatrix(value);
    if (!matrix) return null;
    const quiet = 4;
    const viewSize = matrix.size + quiet * 2;
    const parts: string[] = [];
    for (let r = 0; r < matrix.size; r += 1) {
      for (let c = 0; c < matrix.size; c += 1) {
        if (matrix.modules[r * matrix.size + c] === 1) {
          parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
        }
      }
    }
    return { viewSize, pathData: parts.join('') };
  }, [value]);

  if (!qr) {
    return (
      <div className="ca-qr-fallback">
        {t('内容较长暂无法生成二维码，请使用复制文本或链接方式导入。', 'Content is too long for a QR code. Copy the text or link to import instead.')}
      </div>
    );
  }
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${qr.viewSize} ${qr.viewSize}`}
      shapeRendering="crispEdges"
      className="ca-qr-svg"
    >
      <rect width={qr.viewSize} height={qr.viewSize} fill="#ffffff" />
      <path d={qr.pathData} fill="#111111" />
    </svg>
  );
});

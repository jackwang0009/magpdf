import { Icon } from '@magpdf/ui';
import type { ReactNode } from 'react';
import type { t } from '../../i18n';

export type ComponentId = keyof typeof t.components.items;

// 沿用 docs/images/ui-main.html 的组件缩略图。条码和二维码图形用于识别组件类型。
const QR_MODULES = [
  '11111011111',
  '10001010001',
  '10101010101',
  '10001010001',
  '11111011111',
  '00000000000',
  '11111001110',
  '10001011110',
  '10101011010',
  '10001001010',
  '11111000010',
];
const DATA_MATRIX_MODULES = [
  '1010101010',
  '1001010011',
  '1010001110',
  '1010011011',
  '1111011010',
  '1101110001',
  '1000100100',
  '1010110111',
  '1010110100',
  '1111111111',
];

function BarcodeCard({ children }: { readonly children: ReactNode }) {
  return (
    <>
      <rect x="5" y="2.5" width="30" height="23" rx="2" fill="var(--mg-handle-fill)" />
      <g fill="var(--mg-input)">{children}</g>
    </>
  );
}

function MatrixCode({ rows, size }: { readonly rows: readonly string[]; readonly size: number }) {
  const x = (40 - rows.length * size) / 2;
  const y = (28 - rows.length * size) / 2;
  return (
    <BarcodeCard>
      {rows.flatMap((row, i) =>
        Array.from(row, (cell, j) =>
          cell === '1' ? (
            <rect key={`${i}-${j}`} x={x + j * size} y={y + i * size} width={size} height={size} />
          ) : null,
        ),
      )}
    </BarcodeCard>
  );
}

const previews = {
  text: (
    <text x="20" y="20.5" fontFamily="Georgia, serif" fontSize="17">
      Aa
    </text>
  ),
  date: (
    <>
      <rect x="11" y="4" width="18" height="20" rx="2" stroke="currentColor" fill="none" />
      <path d="M11 9.5h18M15 2.5V6M25 2.5V6" stroke="currentColor" strokeWidth="1.3" />
      <text x="20" y="20.5" fontSize="9" fontWeight="700">
        06
      </text>
    </>
  ),
  serial: (
    <text x="20" y="18.5" fontFamily="var(--mg-mono-font-family)" fontSize="12" fontWeight="700">
      1/N
    </text>
  ),
  checkbox: (
    <>
      <rect x="12" y="6" width="16" height="16" rx="2" stroke="currentColor" fill="none" />
      <path
        d="M15.5 14l3 3 6-6.5"
        stroke="var(--mg-accent)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </>
  ),
  image: (
    <>
      <rect x="8" y="5" width="24" height="18" rx="2" stroke="currentColor" fill="none" />
      <circle cx="14" cy="10.5" r="2" />
      <path
        d="M9 21l7-7 4.5 4.5 3.5-3.5 7 6"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
        fill="none"
      />
    </>
  ),
  line: <path d="M9 22L31 6" stroke="currentColor" strokeWidth="2" fill="none" />,
  rect: (
    <rect x="9" y="6" width="22" height="16" stroke="currentColor" strokeWidth="1.6" fill="none" />
  ),
  code128: (
    <BarcodeCard>
      <path d="M8.5 6h.7v16h-.7z M9.9 6h1.8v16h-1.8z M13.3 6h1.2v16h-1.2z M15.6 6h1.2v16h-1.2z M17.5 6h1.2v16h-1.2z M20.3 6h.7v16h-.7z M21.7 6h1.8v16h-1.8z M24.6 6h.7v16h-.7z M26.4 6h.7v16h-.7z M28.2 6h.7v16h-.7z M30.5 6h.7v16h-.7z" />
    </BarcodeCard>
  ),
  qr: <MatrixCode rows={QR_MODULES} size={1.7} />,
  gs1128: (
    <BarcodeCard>
      <path d="M8.5 5h.7v12.5h-.7z M9.9 5h1.2v12.5h-1.2z M12.7 5h1.8v12.5h-1.8z M15.2 5h1.2v12.5h-1.2z M17.5 5h1.2v12.5h-1.2z M20.3 5h.7v12.5h-.7z M22.1 5h1.2v12.5h-1.2z M24.4 5h1.2v12.5h-1.2z M26.3 5h.7v12.5h-.7z M28.1 5h1.8v12.5h-1.8z" />
      <text x="20" y="23.2" fontSize="5" fontWeight="700">
        (00)
      </text>
    </BarcodeCard>
  ),
  code39: (
    <BarcodeCard>
      <path d="M8 5h.8v12.5h-.8z M10.4 5h2.4v12.5h-2.4z M14.4 5h.8v12.5h-.8z M17.6 5h.8v12.5h-.8z M20 5h2.4v12.5h-2.4z M24 5h.8v12.5h-.8z M26.4 5h2.4v12.5h-2.4z M30.4 5h.8v12.5h-.8z" />
      <text x="20" y="23.2" fontSize="5" fontWeight="700">
        *39*
      </text>
    </BarcodeCard>
  ),
  ean13: (
    <BarcodeCard>
      <path d="M10.4 5h.7v14.5h-.7z M11.8 5h.7v14.5h-.7z M13.2 5h1.2v14.5h-1.2z M15.5 5h1.2v14.5h-1.2z M17.4 5h.7v14.5h-.7z M18.8 5h1.2v14.5h-1.2z M20.7 5h1.2v14.5h-1.2z M23.5 5h1.8v14.5h-1.8z M26.4 5h1.8v14.5h-1.8z" />
      <path
        d="M7.6 5v17.5M9.2 5v17.5M19.2 5v17.5M20.8 5v17.5M30.8 5v17.5M32.4 5v17.5"
        stroke="var(--mg-input)"
        strokeWidth=".8"
      />
    </BarcodeCard>
  ),
  upca: (
    <BarcodeCard>
      <path d="M11.8 5h1.2v14.5h-1.2z M13.9 5h.7v14.5h-.7z M15.5 5h1.8v14.5h-1.8z M17.9 5h.7v14.5h-.7z M21.4 5h1.2v14.5h-1.2z M23.3 5h.7v14.5h-.7z M24.8 5h1.8v14.5h-1.8z M27.2 5h.7v14.5h-.7z" />
      <path
        d="M7.6 5v17.5M9.2 5v17.5M10.6 5v17.5M19.2 5v17.5M20.8 5v17.5M29.4 5v17.5M30.8 5v17.5M32.4 5v17.5"
        stroke="var(--mg-input)"
        strokeWidth=".8"
      />
    </BarcodeCard>
  ),
  itf14: (
    <BarcodeCard>
      <rect
        x="8"
        y="6"
        width="24"
        height="16"
        fill="none"
        stroke="var(--mg-input)"
        strokeWidth="1.6"
      />
      <path d="M10 7.6h1.8v12.8h-1.8z M12.9 7.6h1.2v12.8h-1.2z M15.2 7.6h1.8v12.8h-1.8z M18.1 7.6h1.8v12.8h-1.8z M21 7.6h.7v12.8h-.7z M23.3 7.6h1.8v12.8h-1.8z M25.8 7.6h1.2v12.8h-1.2z M28.6 7.6h1.2v12.8h-1.2z" />
    </BarcodeCard>
  ),
  datamatrix: <MatrixCode rows={DATA_MATRIX_MODULES} size={1.8} />,
  pdf417: (
    <BarcodeCard>
      <path d="M7.5 6h2v16h-2z M10.5 6h.7v16h-.7z M29.5 6h.7v16h-.7z M31.2 6h1.3v16h-1.3z" />
      <path d="M12.5 6h3v3h-3z M17 6h5v3h-5z M23.5 6h4.5v3h-4.5z M12.5 10.5h6v3h-6z M20 10.5h2v3h-2z M23.5 10.5h4.5v3h-4.5z M12.5 15h2.5v3h-2.5z M16.5 15h6.5v3h-6.5z M24.5 15h3.5v3h-3.5z M12.5 19.5h4v2.5h-4z M18 19.5h3v2.5h-3z M22.5 19.5h5.5v2.5h-5.5z" />
    </BarcodeCard>
  ),
  seal: (
    <g color="var(--mg-danger)">
      <circle cx="20" cy="14" r="11" stroke="currentColor" strokeWidth="1.6" fill="none" />
      <path
        d="M20 9l1.18 3.38 3.58.07-2.86 2.17 1.04 3.43L20 16l-2.94 2.05 1.04-3.43-2.86-2.17 3.58-.07Z"
        fill="currentColor"
      />
    </g>
  ),
  signature: (
    <path
      d="M6 19c2.5-6 4.5-10 6-9s-1.8 8.5.5 8.5 3.6-9 5.8-9-.6 7.3 1.4 7.3 2.4-3.8 3.6-4.6 1.4 2.6 3.2 2.6 2.6-1.6 4.5-2.4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  seamseal: (
    // 一枚圆章被切成三条：用 16 px 的图标放大到 24 px，居中放在 40×28 的缩略图里
    <g color="var(--mg-danger)" transform="translate(8 2)">
      <Icon name="seamSeal" size={24} />
    </g>
  ),
  textstamp: (
    <g transform="rotate(-8 20 14)" color="var(--mg-danger)">
      <rect
        x="4.5"
        y="8"
        width="31"
        height="12"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <rect
        x="6.3"
        y="9.8"
        width="27.4"
        height="8.4"
        fill="none"
        stroke="currentColor"
        strokeWidth=".6"
      />
      <text x="20" y="16.7" fontSize="6" fontWeight="900" fill="currentColor">
        TELEX
      </text>
    </g>
  ),
  container: (
    <g stroke="currentColor">
      <rect x="6" y="7" width="28" height="15" rx="1" strokeWidth="1.3" fill="none" />
      <path
        d="M10 9.5v10M13.5 9.5v10M17 9.5v10M20.5 9.5v10M24 9.5v10M27.5 9.5v10M31 9.5v10"
        strokeWidth=".8"
      />
    </g>
  ),
  blno: (
    <text x="20" y="19" fontSize="12" fontWeight="700">
      B/L
    </text>
  ),
  awb: (
    <text x="20" y="19" fontSize="11.5" fontWeight="700">
      AWB
    </text>
  ),
  amountwords: (
    <text x="20" y="19.5" fontFamily="SimSun, serif" fontSize="13">
      壹佰
    </text>
  ),
} satisfies Record<ComponentId, ReactNode>;

export function ComponentPreview({ id }: { readonly id: ComponentId }) {
  return (
    <svg
      className="mg-comp-preview"
      viewBox="0 0 40 28"
      fill="currentColor"
      textAnchor="middle"
      aria-hidden="true"
      focusable="false"
    >
      {previews[id]}
    </svg>
  );
}

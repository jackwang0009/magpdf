import type { BlendMode } from '@magpdf/protocol';
import { useEffect, useState } from 'react';
import type { StyleInfo } from '../../document/documentEditor';
import { t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { useEditorHost } from '../editorHost';
import { PropertySection } from './PropertySection';
import { common, readStylesOf } from './styleReads';

/** 下拉框里正常排在最前，别的照 Photoshop 分组。 */
export const BLEND_GROUPS: readonly {
  readonly key: keyof typeof t.blendModes.groups;
  readonly modes: readonly BlendMode[];
}[] = [
  { key: 'darken', modes: ['darken', 'multiply', 'colorBurn'] },
  { key: 'lighten', modes: ['lighten', 'screen', 'colorDodge'] },
  { key: 'contrast', modes: ['overlay', 'softLight', 'hardLight'] },
  { key: 'difference', modes: ['difference', 'exclusion'] },
  { key: 'color', modes: ['hue', 'saturation', 'color', 'luminosity'] },
];

/**
 * 属性表单里的一行“混合模式”。`values` 是选中的各个对象现在的值（都有才画这一行），不一样时显示“（多种）”。
 */
export function BlendModeRow({
  values,
  disabled,
  disabledReason,
  onChange,
}: {
  readonly values: readonly BlendMode[];
  readonly disabled: boolean;
  /** 灰着的原因（悬停和读屏） */
  readonly disabledReason?: string | undefined;
  readonly onChange: (mode: BlendMode) => void;
}) {
  const value = common(values);
  const option = (mode: BlendMode) => (
    <option key={mode} value={mode}>
      {t.blendModes.names[mode]}
    </option>
  );
  return (
    <>
      <span className="mg-props-label">{t.blendModes.label}</span>
      <select
        className="mg-input"
        aria-label={t.blendModes.label}
        value={value ?? ''}
        disabled={disabled}
        title={disabled ? disabledReason : undefined}
        onChange={(event) => onChange(event.target.value as BlendMode)}
      >
        {value === undefined ? (
          <option value="" disabled>
            {t.blendModes.mixed}
          </option>
        ) : null}
        {option('normal')}
        {BLEND_GROUPS.map(({ key, modes }) => (
          <optgroup key={key} label={t.blendModes.groups[key]}>
            {modes.map(option)}
          </optgroup>
        ))}
      </select>
    </>
  );
}

/** 每个对象都给了混合模式时，按顺序给出它们；有一个没给（或者还没读回来）是 null。 */
export function blendValues(
  styles: readonly StyleInfo[] | null,
  count: number,
): readonly BlendMode[] | null {
  if (styles?.length !== count) return null;
  const values = styles.flatMap((style) => (style.blendMode ? [style.blendMode] : []));
  return values.length === count ? values : null;
}

/**
 * 不全是路径的选区（文字、图像、内容组，可以混着路径）的“外观”一节：只有混合模式。路径的在
 * {@link PathStyleSection} 里和填充、描边排在一起。有一个对象引擎没给混合模式（印章、签名之类）时不画。
 */
export function BlendModeSection({
  ids,
  documentId,
  version,
  readOnlyReason,
}: {
  readonly ids: readonly string[];
  readonly documentId: string;
  /** 文档版本：变了（改过、撤销了）重新读 */
  readonly version: number;
  /** 只读（锁定、不让改的页、权限）时灰着，悬停写它 */
  readonly readOnlyReason?: string | undefined;
}) {
  const editor = useEditorHost()?.documentEditor(documentId) ?? null;
  const idsKey = ids.join(' ');
  const [loaded, setLoaded] = useState<readonly StyleInfo[] | null>(null);
  /** 引擎没改成时加一，重新读回原来的值 */
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!editor) return;
    let current = true;
    readStylesOf(editor, idsKey.split(' ')).then(
      (read) => {
        if (current) setLoaded(read);
      },
      (error: unknown) => console.error('读混合模式失败', error),
    );
    return () => {
      current = false;
    };
  }, [editor, idsKey, version, reload]);

  const values = blendValues(loaded, ids.length);
  if (!values) return null;
  const change = (mode: BlendMode) => {
    if (!editor?.setBlendMode) return;
    setLoaded((current) => current?.map((style) => ({ ...style, blendMode: mode })) ?? current);
    editor.setBlendMode(ids, mode, {
      failed: (message) => {
        editorStore.getState().setStatusMessage(message, 'warning');
        setReload((n) => n + 1);
      },
    });
  };
  return (
    <PropertySection title={t.properties.appearance}>
      <div className="mg-props-form mg-appearance-form">
        <BlendModeRow
          values={values}
          disabled={readOnlyReason !== undefined || !editor?.setBlendMode}
          disabledReason={readOnlyReason}
          onChange={change}
        />
      </div>
    </PropertySection>
  );
}

import { useRef, useState } from 'react';
import type { GuideAxis } from '../document/guides';
import { guideKey } from '../document/guides';
import { mmToPt, ptToMm } from '../geometry';
import { format, t } from '../i18n';
import type { EditorStore, GuideTarget } from '../store/editorStore';
import { NumberField } from './NumberField';
import { useModalDialog } from './useModalDialog';

/**
 * 双击参考线弹的小框（《交互设计》8）：位置从页面左上角量（mm），能写算式。回车、“确定”生效，Esc、“取消”不改。
 */
export function GuideDialog({
  axis,
  position,
  max,
  onSubmit,
  onCancel,
}: {
  readonly axis: GuideAxis;
  /** 现在的位置（pt） */
  readonly position: number;
  /** 页面的宽或高（pt） */
  readonly max: number;
  readonly onSubmit: (position: number) => void;
  readonly onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useModalDialog(dialog, false);
  const [value, setValue] = useState(() => ptToMm(position));
  const latest = useRef(value);
  /** 刚写的不对（看不懂、超出页面）：这一下回车、确定不生效 */
  const rejected = useRef(false);
  const [problem, setProblem] = useState<string | null>(null);
  const limit = ptToMm(max);
  const label = axis === 'x' ? t.guideDialog.x : t.guideDialog.y;

  const reject = (message: string) => {
    rejected.current = true;
    setProblem(message);
  };
  const commit = (mm: number) => {
    // 显示两位小数，页面的宽高也舍到两位再比
    if (mm < 0 || mm > limit + 0.005) {
      reject(format(t.guideDialog.range, { max: limit.toFixed(2) }));
      return;
    }
    rejected.current = false;
    latest.current = Math.min(mm, limit);
    setValue(latest.current);
    setProblem(null);
  };
  const submit = () => {
    if (rejected.current) {
      rejected.current = false;
      return;
    }
    onSubmit(mmToPt(latest.current));
  };

  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-template-dialog mg-guide-dialog"
      aria-label={t.guideDialog.title}
      onKeyDown={(event) => {
        event.stopPropagation();
        // 框里的回车先让写的值生效（NumberField 处理过了），接着就是“确定”；焦点在按钮上时按按钮
        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
        if (event.target instanceof HTMLButtonElement) return;
        event.preventDefault();
        submit();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <header className="mg-dialog-title">{t.guideDialog.title}</header>
      <label className="mg-guide-dialog-row">
        <span>{label}</span>
        <NumberField
          label={label}
          value={value}
          unit="mm"
          onCommit={commit}
          onInvalid={() => reject(t.guideDialog.invalid)}
        />
      </label>
      {problem ? (
        <p className="mg-dialog-meta mg-preferences-problem" role="alert">
          {problem}
        </p>
      ) : null}
      <footer className="mg-dialog-actions">
        <button type="button" onClick={onCancel}>
          {t.guideDialog.cancel}
        </button>
        <button type="button" onClick={submit}>
          {t.guideDialog.ok}
        </button>
      </footer>
    </dialog>
  );
}

/** 按 store 里记着的是哪条参考线开框；这条没有了（删掉了、页删掉了）就不开。 */
export function GuidePositionDialog({
  store,
  target,
}: {
  readonly store: EditorStore;
  readonly target: GuideTarget;
}) {
  const { documentId, pageKey, guideId } = target;
  const doc = store.getState().documents[documentId];
  const page = doc?.snapshot.pages.find((each) => guideKey(each) === pageKey);
  const guide = doc?.guides?.get(pageKey)?.find((each) => each.id === guideId);
  if (!page || !guide) return null;
  const close = () => store.getState().setGuideDialog(null);
  return (
    <GuideDialog
      key={guideId}
      axis={guide.axis}
      position={guide.position}
      max={guide.axis === 'x' ? page.width : page.height}
      onSubmit={(position) => {
        store.getState().moveGuide(documentId, pageKey, guideId, pageKey, position);
        close();
      }}
      onCancel={close}
    />
  );
}

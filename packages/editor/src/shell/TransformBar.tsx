import { VerticalSeparator } from '@magpdf/ui';
import { useRef } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import { localHandle, poseParams, recordPose, withParams } from '../document/freeTransform';
import type { Pose, TransformParams, TransformSession } from '../document/freeTransform';
import { rectCenter } from '../geometry';
import type { Point } from '../geometry';
import { t } from '../i18n';
import { editorStore, useEditorStore } from '../store/editorStore';
import type { HandleId } from '../tools/handles';
import { LengthField } from './LengthField';
import { NumberField } from './NumberField';
import type { ScrubPreview } from './NumberField';
import { RatioLock } from './RatioLock';
import { useShellCommands } from './shellContext';

/** 九宫格的九个位置，从左到右、从上到下；和 `t.transform.pivotAt` 一一对应。 */
const PIVOTS: readonly (HandleId | 'center')[] = [
  'nw',
  'n',
  'ne',
  'w',
  'center',
  'e',
  'sw',
  's',
  'se',
];

/**
 * 鼠标点选项栏里的按钮不把焦点抢过来（回车还是确定、方向键还是挪框）；框里正在写的数先交掉。
 */
function keepCanvasFocus(event: MouseEvent) {
  event.preventDefault();
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

/** 焦点在按钮上时空格是按那个按钮，不当抓手。 */
function keepSpace(event: KeyboardEvent) {
  if (event.key === ' ' && event.target instanceof HTMLButtonElement) event.stopPropagation();
}

/** 按现在的会话改；没有会话（刚确定、取消了）时什么也不做。 */
function update(change: (session: TransformSession) => TransformSession) {
  const { transform, setTransform } = editorStore.getState();
  if (transform) setTransform(change(transform));
}

function apply(patch: Partial<TransformParams>) {
  update((session) => recordPose(session, withParams(session.start, session.pose, patch)));
}

const complain = (message: string) => editorStore.getState().setStatusMessage(message, 'warning');

/**
 * 自由变换时的选项栏（《交互设计》2.2）：参考点九宫格，参考点的 X、Y（mm），宽、高（%，中间是等比的锁），角度、
 * 水平斜切（度），翻转，确定、取消。改数字马上看得到；数字框里回车一下生效，再回车确定整个变换。
 */
export function TransformBar({ session }: { readonly session: TransformSession }) {
  const commands = useShellCommands();
  const setLockRatio = useEditorStore((s) => s.setLockRatio);
  const params = poseParams(session.pose);
  const origin = session.pageOrigin;
  const commit = () => commands.controller()?.commitTransform();
  const cancel = () => commands.controller()?.cancelTransform();
  const fieldKeys = {
    onEnter: commit,
    onEscape: cancel,
    onInvalid: () => complain(t.transform.badNumber),
  };
  const ratio = session.uniform !== null || session.lockRatio;

  /** 宽、高的百分数；锁着时另一边按同样的倍数跟着改（翻过去的那一边保持翻着）。改不了时是 null */
  const scaled = (
    axis: 'scaleX' | 'scaleY',
    percent: number,
    base: TransformParams,
  ): Partial<TransformParams> | null => {
    const next = percent / 100;
    if (next < 0 && session.distort !== null) {
      complain(session.distort);
      return null;
    }
    const other = axis === 'scaleX' ? 'scaleY' : 'scaleX';
    const old = base[axis];
    return ratio && Math.abs(old) > 1e-9
      ? { [axis]: next, [other]: base[other] * Math.abs(next / old) }
      : { [axis]: next };
  };
  const scale = (axis: 'scaleX' | 'scaleY', percent: number) => {
    const patch = scaled(axis, percent, params);
    if (patch) apply(patch);
  };

  /** 按住名称拖之前的样子 */
  const scrubbedFrom = useRef<Pose | null>(null);
  /**
   * 按住名称拖改值：拖着实时改预览（都从拖之前的样子算），松开记成一步（自由变换里能 Ctrl+Z），Esc 回到拖之前。
   */
  const preview = (
    patch: (value: number, base: TransformParams) => Partial<TransformParams> | null,
  ): ScrubPreview => ({
    move: (value) => {
      const { transform, setTransform } = editorStore.getState();
      if (!transform) return;
      const from = (scrubbedFrom.current ??= transform.pose);
      const change = patch(value, poseParams(from));
      if (change) setTransform({ ...transform, pose: withParams(transform.start, from, change) });
    },
    end: () => {
      const from = scrubbedFrom.current;
      scrubbedFrom.current = null;
      if (from) update((now) => recordPose(now, now.pose, from));
    },
    cancel: () => {
      const from = scrubbedFrom.current;
      scrubbedFrom.current = null;
      if (from) update((now) => ({ ...now, pose: from }));
    },
  });

  const pivotLocal = (at: HandleId | 'center'): Point =>
    at === 'center' ? rectCenter(session.start) : localHandle(session.start, at);
  const current = PIVOTS.findIndex((at) => {
    const point = pivotLocal(at);
    return (
      Math.abs(point.x - session.pose.pivot.x) < 1e-6 &&
      Math.abs(point.y - session.pose.pivot.y) < 1e-6
    );
  });
  const choosePivot = (index: number) =>
    update((s) => recordPose(s, { ...s.pose, pivot: pivotLocal(PIVOTS[index]!) }));
  /** 九宫格里方向键换位置，整组只占一个 Tab 位。 */
  const onPivotKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -3, ArrowDown: 3 }[event.key];
    if (step === undefined) return;
    // 别让方向键同时去挪框
    event.preventDefault();
    event.stopPropagation();
    const next = (current < 0 ? 4 : current) + step;
    if (next < 0 || next > 8) return;
    choosePivot(next);
    event.currentTarget.querySelectorAll('button')[next]?.focus();
  };

  const position = (axis: 'x' | 'y', pt: number) => {
    if (!origin) return;
    apply({ position: { ...params.position, [axis]: origin[axis] + pt } });
  };
  const across = origin ? undefined : t.transform.acrossPages;

  return (
    <div
      className="mg-transform-bar"
      role="group"
      aria-label={t.transform.bar}
      onKeyDown={keepSpace}
    >
      <div
        className="mg-pivot-grid"
        role="radiogroup"
        aria-label={t.transform.pivot}
        onKeyDown={onPivotKey}
      >
        {PIVOTS.map((at, index) => (
          <button
            key={at}
            type="button"
            role="radio"
            aria-checked={index === current}
            aria-label={t.transform.pivotAt[index]}
            title={t.transform.pivotAt[index]}
            tabIndex={index === (current < 0 ? 4 : current) ? 0 : -1}
            onMouseDown={keepCanvasFocus}
            onClick={() => choosePivot(index)}
          />
        ))}
      </div>
      {(['x', 'y'] as const).map((axis) => (
        <span key={axis} className="mg-option-field mg-option-number">
          <LengthField
            caption={t.transform[axis]}
            preview={preview((pt, base) =>
              origin ? { position: { ...base.position, [axis]: origin[axis] + pt } } : null,
            )}
            label={t.transform[axis === 'x' ? 'pivotX' : 'pivotY']}
            value={origin ? params.position[axis] - origin[axis] : null}
            disabled={!origin}
            title={across}
            onCommit={(pt) => position(axis, pt)}
            {...fieldKeys}
          />
        </span>
      ))}
      <span className="mg-option-field mg-option-number">
        <NumberField
          caption={t.transform.width}
          // 拖过 0 时跳过（缩成没有了）
          preview={preview((value, base) => (value ? scaled('scaleX', value, base) : null))}
          label={t.transform.width}
          value={params.scaleX * 100}
          unit="%"
          onCommit={(value) => scale('scaleX', value)}
          {...fieldKeys}
        />
      </span>
      <RatioLock
        locked={ratio}
        fixed={session.uniform ?? undefined}
        onMouseDown={keepCanvasFocus}
        onChange={(lockRatio) => {
          update((s) => ({ ...s, lockRatio }));
          setLockRatio(lockRatio);
        }}
      />
      <span className="mg-option-field mg-option-number">
        <NumberField
          caption={t.transform.height}
          preview={preview((value, base) => (value ? scaled('scaleY', value, base) : null))}
          label={t.transform.height}
          value={params.scaleY * 100}
          unit="%"
          onCommit={(value) => scale('scaleY', value)}
          {...fieldKeys}
        />
      </span>
      <span className="mg-option-field mg-option-number">
        <NumberField
          caption={t.transform.angle}
          preview={preview((angle) => ({ angle }))}
          label={t.transform.angle}
          value={params.angle}
          unit="°"
          disabled={session.rotate !== null}
          title={session.rotate ?? undefined}
          onCommit={(angle) => apply({ angle })}
          {...fieldKeys}
        />
      </span>
      <span className="mg-option-field mg-option-number">
        <NumberField
          caption={t.transform.skew}
          preview={preview((skew) => ({ skew }))}
          label={t.transform.skew}
          value={params.skew}
          unit="°"
          disabled={session.distort !== null}
          title={session.distort ?? undefined}
          onCommit={(skew) => apply({ skew })}
          {...fieldKeys}
        />
      </span>
      <VerticalSeparator />
      {(['object.flipHorizontal', 'object.flipVertical'] as const).map((command) => {
        const label =
          command === 'object.flipHorizontal'
            ? t.transform.flipHorizontal
            : t.transform.flipVertical;
        return (
          <button
            key={command}
            type="button"
            className="mg-option-button"
            disabled={session.distort !== null}
            title={session.distort ?? label}
            onMouseDown={keepCanvasFocus}
            onClick={() => commands.run(command)}
          >
            {label}
          </button>
        );
      })}
      <VerticalSeparator />
      <button
        type="button"
        className="mg-option-button mg-primary"
        title={`${t.transform.confirm}（Enter）`}
        onMouseDown={keepCanvasFocus}
        onClick={commit}
      >
        {t.transform.confirm}
      </button>
      <button
        type="button"
        className="mg-option-button"
        title={`${t.transform.cancel}（Esc）`}
        onMouseDown={keepCanvasFocus}
        onClick={cancel}
      >
        {t.transform.cancel}
      </button>
    </div>
  );
}

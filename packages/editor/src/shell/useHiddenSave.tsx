import { useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { isSeamPart } from '../document/objectLabel';
import { format, t } from '../i18n';
import type { EditorStore } from '../store/editorStore';
import { hiddenObjects, needsHiddenQuestion, undeletableHidden } from '../store/hiddenObjects';
import type { EditorHost } from './editorHost';
import { HiddenSaveDialog } from './HiddenSaveDialog';
import { SeamDeleteDialog } from './SeamDeleteDialog';

/** 问过之后打算怎么办。 */
export type HiddenPlan =
  | { readonly kind: 'show' }
  | { readonly kind: 'keep' }
  | { readonly kind: 'delete'; readonly withSeamGroup: boolean };

type Choice = HiddenPlan['kind'] | null;

/** 正在问用户的事。`key` 每问一次换一个：对话框重新挂上，焦点回到默认的按钮。 */
type Question = { readonly key: number } & (
  | {
      readonly kind: 'hidden';
      readonly name: string;
      readonly count: number;
      readonly answer: (choice: Choice) => void;
    }
  | {
      readonly kind: 'seam';
      readonly parts: number;
      readonly others: number;
      /** 真是整枚都删，假是只删隐藏的，null 是取消 */
      readonly answer: (withSeamGroup: boolean | null) => void;
    }
);

export interface HiddenSaveGuard {
  /** 正在问、或者正在照回答删：这期间别的保存、关闭先不理 */
  busy(): boolean;
  /** 保存这份文档之前要不要问 */
  needed(documentId: string): boolean;
  /** 问。点“取消”（Esc）得到 null，什么也不改 */
  ask(documentId: string): Promise<HiddenPlan | null>;
  /** 照回答做。做不成（删不掉）时告诉用户为什么，返回 false：这份文档不要保存 */
  apply(documentId: string, plan: HiddenPlan): Promise<boolean>;
}

/**
 * 保存时还有隐藏的对象（《交互设计》2.3）：问“恢复显示”“删除这些对象”“照常保存”，照回答做。存盘本身由调用的人
 * 来：`needed` 为假直接存；为真时先 `ask`，得到打算再 `apply`，它返回 true 才存。`dialog` 要放进界面里。
 */
export function useHiddenSave(
  store: EditorStore,
  host: EditorHost | undefined,
  notify: (message: string) => void,
): { readonly guard: HiddenSaveGuard; readonly dialog: ReactNode } {
  const [question, setQuestion] = useState<Question | null>(null);
  const working = useRef(0);
  const asked = useRef(0);

  const guard = useMemo<HiddenSaveGuard>(() => {
    const put = <T,>(build: (key: number, answer: (value: T) => void) => Question) =>
      new Promise<T>((resolve) => {
        setQuestion(
          build(++asked.current, (value) => {
            setQuestion(null);
            resolve(value);
          }),
        );
      });
    const during = async <T,>(work: () => Promise<T>): Promise<T> => {
      working.current++;
      try {
        return await work();
      } finally {
        working.current--;
      }
    };

    const ask = async (documentId: string): Promise<HiddenPlan | null> => {
      const doc = store.getState().documents[documentId];
      if (!doc) return null;
      const choice = await put<Choice>((key, answer) => ({
        key,
        kind: 'hidden',
        name: doc.snapshot.name,
        count: hiddenObjects(doc).length,
        answer,
      }));
      if (choice === null) return null;
      if (choice !== 'delete') return { kind: choice };
      // 藏着的里面有骑缝章的分片时，和平常删除一样先问整枚删不删。反正删不掉的话不用问
      const now = store.getState().documents[documentId];
      const objects = now ? hiddenObjects(now) : [];
      const parts = objects.filter(isSeamPart).length;
      if (!now || parts === 0 || undeletableHidden(now)) {
        return { kind: 'delete', withSeamGroup: false };
      }
      const withSeamGroup = await put<boolean | null>((key, answer) => ({
        key,
        kind: 'seam',
        parts,
        others: objects.length - parts,
        answer,
      }));
      return withSeamGroup === null ? null : { kind: 'delete', withSeamGroup };
    };

    const apply = async (documentId: string, plan: HiddenPlan): Promise<boolean> => {
      const state = store.getState();
      const doc = state.documents[documentId];
      if (!doc) return false;
      if (plan.kind === 'keep') {
        state.keepHidden(documentId);
        return true;
      }
      if (plan.kind === 'show') {
        state.setHidden(documentId, doc.hidden ?? [], false);
        return true;
      }
      const name = doc.snapshot.name;
      const blocked = undeletableHidden(doc);
      if (blocked) {
        const params = { name, n: blocked.count, detail: blocked.detail };
        notify(format(t.hiddenSave[blocked.reason], params));
        return false;
      }
      const ids = hiddenObjects(doc).map((object) => object.id);
      // 问的时候还在、现在一个也没有了（问着的时候引擎重启过）：用户要删的没删掉，不能就这么存
      if (ids.length === 0) {
        notify(format(t.hiddenSave.changed, { name }));
        return false;
      }
      const editor = host?.documentEditor(documentId);
      if (!editor) return false;
      return new Promise<boolean>((resolve) => {
        editor.deleteObjects(ids, plan.withSeamGroup ? { withSeamGroup: true } : undefined, {
          done: () => resolve(true),
          failed: (reason) => {
            notify(format(t.hiddenSave.deleteFailed, { name, reason }));
            resolve(false);
          },
        });
      });
    };

    return {
      busy: () => working.current > 0,
      needed: (documentId) => {
        const doc = store.getState().documents[documentId];
        // 不是宿主打开的文档存不了，不用问
        return Boolean(doc && host?.documentEditor(documentId) && needsHiddenQuestion(doc));
      },
      ask: (documentId) => during(() => ask(documentId)),
      apply: (documentId, plan) => during(() => apply(documentId, plan)),
    };
  }, [store, host, notify]);

  let dialog: ReactNode = null;
  if (question?.kind === 'hidden') {
    dialog = (
      <HiddenSaveDialog
        key={question.key}
        name={question.name}
        count={question.count}
        onShow={() => question.answer('show')}
        onDelete={() => question.answer('delete')}
        onKeep={() => question.answer('keep')}
        onCancel={() => question.answer(null)}
      />
    );
  } else if (question?.kind === 'seam') {
    dialog = (
      <SeamDeleteDialog
        key={question.key}
        hidden
        parts={question.parts}
        others={question.others}
        onAll={() => question.answer(true)}
        onOnly={() => question.answer(false)}
        onCancel={() => question.answer(null)}
      />
    );
  }
  return { guard, dialog };
}

import { canvasRegistry } from '../../canvas/canvasController';
import { fillLike, parseAmount } from '../../document/amounts';
import { format, t } from '../../i18n';
import { useLastSum } from '../useLastSum';

interface FillSumProps {
  readonly documentId: string;
  /** 选中的这个文字对象 */
  readonly objectId: string;
  /** 这个文字对象现在的文字（完整的，带首尾空格） */
  readonly current: string;
  /** 「内容」输入框是不是灰的 */
  readonly locked: boolean;
  /** 把这段文字交出去（和在「内容」里写好回车一样） */
  readonly onFill: (text: string) => void;
}

/**
 * 两个面板「内容」下面的“填入合计”：状态栏认出过几个数的合计（`DocumentState.lastSum` 记着是哪几个），这段文字
 * 又是个能照着填的数时，点一下把它们现在的合计照这段文字原来的写法填进去（一步撤销）。已经一样时写一行“一致”，
 * 给用户核对；选中的就是其中一个加数时不出。
 * 这两样都没有、而这段文字是个数时，写一行怎么求和（不改文档，「内容」灰着也写）。都放在两列表单的控件那一列，
 * 前面补一个空格子。
 */
export function FillSum({ documentId, objectId, current, locked, onFill }: FillSumProps) {
  const sum = useLastSum(documentId, objectId);
  const filled = sum && !locked ? fillLike(current, sum) : null;
  if (sum && filled !== null) {
    return (
      <>
        <span />
        {filled === current ? (
          <p className="mg-props-hint mg-fill-sum">
            {format(t.properties.sumMatches, { n: sum.count })}
          </p>
        ) : (
          <button
            type="button"
            className="mg-props-action mg-fill-sum"
            title={format(t.properties.fillSumHint, { n: sum.count })}
            // 焦点不从「内容」框里拿走：框里写了一半的字不先交出去，直接换成合计
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              // 画布上正写着的字先交掉，和别的修改一样
              canvasRegistry.get(documentId)?.commitTextEdit();
              onFill(filled);
            }}
          >
            {format(t.properties.fillSum, { sum: filled.trim() })}
          </button>
        )}
      </>
    );
  }
  // 加数那一页的字还没读回来（刚填完、刚改完的那一下）时，能改的文字先不写提示，免得闪一下又换掉
  if ((sum === undefined && !locked) || parseAmount(current) === null) return null;
  return (
    <>
      <span />
      <p className="mg-props-hint mg-sum-tip">{t.properties.sumTip}</p>
    </>
  );
}

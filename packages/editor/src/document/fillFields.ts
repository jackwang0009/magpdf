/**
 * 套打的填写视图（方案 10.6、《交互设计》6.7）要的东西：整份文档的字段按填写顺序排好，各自的名称和主参数。
 * 状态栏的计数、打印对话框顶上的提醒也用这里的。
 */
import type { ParamDef } from '@magpdf/protocol';
import { componentDef, paramDefault, readParam } from './componentParams';
import { componentName } from './components';
import type { ComponentValues, PlaceableComponent } from './components';
import { fieldsInOrder, hasBackdrop } from './fieldOrder';
import type { PageObject, PageSnapshot } from './types';

export interface FillField {
  readonly page: number;
  /** 在这一页的填写顺序里排第几（从 1 数），和画布上的序号徽章一样 */
  readonly number: number;
  readonly object: PageObject;
  /** 字段名；没起名字的用组件名，同一种有几个时带上第几个（“文本 3”） */
  readonly label: string;
}

/** 整份文档的字段：一页一页排，页内按填写顺序。 */
export function fillFields(pages: readonly PageSnapshot[]): FillField[] {
  const found = pages.flatMap((page) =>
    fieldsInOrder(page.objects).map((object, at) => ({ page: page.index, number: at + 1, object })),
  );
  const total = new Map<PlaceableComponent, number>();
  for (const { object } of found) {
    const { kind } = object.component!;
    total.set(kind, (total.get(kind) ?? 0) + 1);
  }
  const seen = new Map<PlaceableComponent, number>();
  return found.map((field) => {
    const { kind, field: info } = field.object.component!;
    const nth = (seen.get(kind) ?? 0) + 1;
    seen.set(kind, nth);
    const name = componentName(kind);
    return { ...field, label: info?.name ?? (total.get(kind)! > 1 ? `${name} ${nth}` : name) };
  });
}

/** 填写视图里能改的那一个参数：勾选框是它的状态，别的组件是内容。 */
export function mainParam(kind: PlaceableComponent): ParamDef | undefined {
  const key = kind === 'checkbox' ? 'checkbox.state' : 'content';
  return componentDef(kind)?.params.find((param) => param.key === key);
}

/** 主参数现在的值，填写视图的框里显示的字。 */
export function mainValue(kind: PlaceableComponent, values: ComponentValues): string {
  const param = mainParam(kind);
  if (!param) return values.content;
  return String(readParam(values, param.key) ?? paramDefault(param) ?? '');
}

/** 只改主参数的 `comp.update` 参数。 */
export function mainPatch(kind: PlaceableComponent, value: string): Partial<ComponentValues> {
  return kind === 'checkbox' ? { checkbox: { state: value } } : { content: value };
}

/** 改过主参数以后的全部参数（给 `checkComponent` 查）。 */
export function withMainValue(
  kind: PlaceableComponent,
  values: ComponentValues,
  value: string,
): ComponentValues {
  return kind === 'checkbox'
    ? { ...values, checkbox: { ...values.checkbox, state: value } }
    : { ...values, content: value };
}

/** 算不算填了：勾选框、日期总算；别的看内容是不是空的。 */
function filled(object: PageObject): boolean {
  const { kind, values } = object.component!;
  return kind === 'checkbox' || kind === 'date' || values.content.trim() !== '';
}

export interface FillSummary {
  readonly filled: number;
  readonly total: number;
  /** 放不下的有几项 */
  readonly overflow: number;
}

/** 状态栏上的计数；不是套打文档（哪一页都没有底图）时是 null。 */
export function fillSummary(pages: readonly PageSnapshot[]): FillSummary | null {
  if (!pages.some(hasBackdrop)) return null;
  const fields = pages.flatMap((page) => fieldsInOrder(page.objects));
  return {
    filled: fields.filter(filled).length,
    total: fields.length,
    overflow: fields.filter((object) => object.component!.box?.overflow).length,
  };
}

/** 放不下的字段叫什么（打印之前提醒用），按填写顺序。 */
export function overflowingNames(pages: readonly PageSnapshot[]): string[] {
  return fillFields(pages)
    .filter((field) => field.object.component!.box?.overflow)
    .map((field) => field.label);
}

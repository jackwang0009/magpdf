import { useMemo } from 'react';
import { Icon } from '@magpdf/ui';
import type { PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import { editorStore, useEditorStore } from '../store/editorStore';
import { pageReason, readOnlyReason, restrictedItems, restrictedNeed } from '../store/pageAccess';
import { TiltBanner } from './TiltBanner';

/** 提示条里最多列出几个页码，再多就写“等 N 页” */
const LISTED_PAGES = 3;

/**
 * 文档面板顶部的提示条（《交互设计》9.1）：说的是整份文档的状态，不是某一次操作的结果。有七种，可能同时出现，从上到下：
 * 开着的是模板本身（《交互设计》6.1），说明保存以后会怎样；文档已签名，说明保存以后签名怎么显示（方案 9.2）；作者用权限密码限制了文档，只列不许的，后面是“输入权限密码…”
 * （方案 9.4）；有的页没有通过保真校验，只能在上面添加内容（方案 2.3）；有的页连添加内容都不行，只能查看，说引擎给的
 * 原因；文档里有套打底图（方案 10.6），提醒底图不打印、打印前校准偏移；认出有放倒的扫描页（{@link TiltBanner}）。
 * 对象还没取来的页不算。
 */
export function DocumentBanner({ documentId }: { readonly documentId: string }) {
  const pages = useEditorStore((state) => state.documents[documentId]?.snapshot.pages);
  const signed = useEditorStore((state) => state.documents[documentId]?.signed);
  const encrypted = useEditorStore((state) => state.documents[documentId]?.encrypted);
  const permissions = useEditorStore((state) => state.documents[documentId]?.permissions);
  const template = useEditorStore((state) => state.documents[documentId]?.template);
  const frozen = (pages ?? []).filter((page) => page.overlayOnly && !page.overlayOnly.readOnly);
  const readOnly = readOnlyMessage(pages ?? []);
  const backdrop = useMemo(
    () => (pages ?? []).some((page) => page.objects.some((object) => object.backdrop)),
    [pages],
  );
  return (
    <>
      {template ? (
        <div className="mg-doc-banner mg-template-banner" role="status">
          <Icon name="info" size={14} />
          <span>
            {format(t.templates.editingBanner, { name: template.name })}
            {template.shared ? t.templates.editingShared : ''}
          </span>
        </div>
      ) : null}
      {signed ? (
        <div className="mg-doc-banner" role="status">
          <Icon name="info" size={14} />
          <span>{encrypted ? t.signed.bannerNoSave : t.signed.banner}</span>
        </div>
      ) : null}
      {permissions ? (
        <div className="mg-doc-banner mg-permission-banner" role="status">
          <Icon name="info" size={14} />
          <span>
            {format(t.permission.banner, {
              items: restrictedItems(permissions).join(t.permission.itemSeparator),
            })}
          </span>
          <button
            type="button"
            className="mg-option-button"
            onClick={() =>
              editorStore
                .getState()
                .requestPermission({ documentId, need: restrictedNeed(permissions) })
            }
          >
            {t.permission.unlock}
          </button>
        </div>
      ) : null}
      {frozen.length > 0 ? (
        <div className="mg-doc-banner" role="status" title={overlayOnlyDetail(frozen)}>
          <Icon name="info" size={14} />
          <span>{overlayOnlyMessage(frozen.map((page) => page.index))}</span>
        </div>
      ) : null}
      {readOnly !== null ? (
        <div className="mg-doc-banner" role="status">
          <Icon name="info" size={14} />
          <span>{readOnly}</span>
        </div>
      ) : null}
      {backdrop ? (
        <div className="mg-doc-banner" role="status">
          <Icon name="info" size={14} />
          <span>{t.overlay.banner}</span>
        </div>
      ) : null}
      <TiltBanner documentId={documentId} />
    </>
  );
}

/** 给用户看的说明：哪几页不能修改原有内容（页序号从 0 开始，显示时从 1 开始）。 */
export function overlayOnlyMessage(pages: readonly number[]): string {
  const listed = pages
    .slice(0, LISTED_PAGES)
    .map((index) => index + 1)
    .join(t.overlayOnly.pageSeparator);
  if (pages.length === 1) return format(t.overlayOnly.onePage, { pages: listed });
  if (pages.length <= LISTED_PAGES) return format(t.overlayOnly.somePages, { pages: listed });
  return format(t.overlayOnly.manyPages, { pages: listed, n: pages.length });
}

/**
 * 连添加内容都不行的页的那一条：引擎给的原因，页码在前；整份文档都这样时不列页码。没有这种页时是 null。
 */
export function readOnlyMessage(pages: readonly PageSnapshot[]): string | null {
  const blocked = pages.filter((page) => readOnlyReason(page) !== null);
  if (blocked.length === 0) return null;
  const reasons = [...new Set(blocked.map((page) => readOnlyReason(page)!))].join('；');
  if (blocked.length === pages.length) return reasons;
  return pageReason(
    blocked.map((page) => page.index),
    reasons,
  );
}

/** 悬停时显示的详细信息：引擎给的具体原因，相同的只写一次。没有原因时不显示。 */
export function overlayOnlyDetail(pages: readonly PageSnapshot[]): string | undefined {
  const reasons = [...new Set(pages.map((page) => page.overlayOnly?.reason ?? ''))].filter(Boolean);
  if (reasons.length === 0) return undefined;
  return format(t.overlayOnly.detail, { reason: reasons.join('；') });
}

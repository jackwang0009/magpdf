import { Icon } from '@magpdf/ui';
import type { IconName } from '@magpdf/ui';
import { useEffect, useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface ContextMenuProps {
  /** 弹出的位置（视口坐标）；放不下时往里挪 */
  readonly x: number;
  readonly y: number;
  readonly label: string;
  /** 打开菜单的那个元素：按 Esc 关菜单时焦点回到它 */
  readonly opener: HTMLElement | null;
  readonly onClose: () => void;
  readonly className?: string;
  readonly children: ReactNode;
}

/**
 * 面板里的右键菜单：挂在 body 上，打开时焦点在第一个能点的项上。点菜单外面、窗口缩放、
 * 任何地方滚动、按 Tab 都关掉；按 Esc 关掉并把焦点还给打开它的元素。
 */
export function ContextMenu({
  x,
  y,
  label,
  opener,
  onClose,
  className,
  children,
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useLayoutEffect(() => {
    close.current = onClose;
  });

  useLayoutEffect(() => {
    const popup = menuRef.current;
    if (!popup) return;
    const { width, height } = popup.getBoundingClientRect();
    popup.style.left = Math.max(0, Math.min(x, window.innerWidth - width)) + 'px';
    popup.style.top = Math.max(0, Math.min(y, window.innerHeight - height)) + 'px';
    const firstItem = popup.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? popup;
    firstItem.focus({ preventScroll: true });
  }, [x, y]);

  useEffect(() => {
    const dismiss = () => close.current();
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      dismiss();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
    };
  }, []);

  return createPortal(
    <div
      ref={menuRef}
      className={className ? `mg-menu-popup ${className}` : 'mg-menu-popup'}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
          opener?.focus({ preventScroll: true });
        }
        if (event.key === 'Tab') onClose();
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

/** 右键菜单里的一项。 */
export function ContextMenuItem({
  icon,
  label,
  disabled,
  title,
  onSelect,
}: {
  readonly icon?: IconName;
  readonly label: string;
  readonly disabled?: boolean;
  /** 悬停时说的话，比如灰着的原因 */
  readonly title?: string | undefined;
  readonly onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className="mg-menu-item"
      disabled={disabled}
      title={title}
      onClick={() => {
        if (!disabled) onSelect();
      }}
    >
      <span className="mg-menu-check">{icon ? <Icon name={icon} size={12} /> : null}</span>
      <span className="mg-menu-label">{label}</span>
    </button>
  );
}

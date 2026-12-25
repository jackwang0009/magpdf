import { Icon } from '@magpdf/ui';
import type { IconName } from '@magpdf/ui';
import { useEffect, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { menuPosition } from './menuPosition';

export interface ContextMenuProps {
  /** 弹出的位置（视口坐标）；放不下时放到另一边，见 {@link menuPosition} */
  readonly x: number;
  readonly y: number;
  readonly label: string;
  /** 打开菜单的那个元素：按 Esc 关菜单时焦点回到它 */
  readonly opener: HTMLElement | null;
  /** 开关菜单的按钮：点它不在这里关（按钮自己管开、合），其余同 {@link opener} */
  readonly toggle?: HTMLElement | null;
  readonly onClose: () => void;
  readonly className?: string;
  /**
   * 菜单挂在哪个元素里，默认 body。对话框（`showModal`）里弹的菜单要挂在那个 `<dialog>` 里面：挂在 body 上的
   * 点不到。
   */
  readonly container?: HTMLElement | null;
  readonly children: ReactNode;
}

/** 上下键在这些项之间走 */
const ITEMS = '[role="menuitem"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)';

/** 上下键走到上一项、下一项（到头绕回去），Home、End 到第一项、最后一项。 */
function moveFocus(event: KeyboardEvent<HTMLDivElement>): void {
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(ITEMS));
  if (items.length === 0) return;
  const at = items.indexOf(document.activeElement as HTMLButtonElement);
  let next: number;
  switch (event.key) {
    case 'ArrowDown':
      next = (at + 1) % items.length;
      break;
    case 'ArrowUp':
      next = at <= 0 ? items.length - 1 : at - 1;
      break;
    case 'Home':
      next = 0;
      break;
    case 'End':
      next = items.length - 1;
      break;
    default:
      return;
  }
  event.preventDefault();
  // 菜单里能滚的那一段跟着滚到看得见
  items[next]!.focus();
}

/**
 * 面板里的右键菜单：默认挂在 body 上，打开时焦点在第一个能点的项上，上下键在项之间走。点菜单外面、窗口缩放、
 * 菜单以外的地方滚动、按 Tab 都关掉；按 Esc 关掉并把焦点还给打开它的元素。
 */
export function ContextMenu({
  x,
  y,
  label,
  opener,
  toggle,
  onClose,
  className,
  container,
  children,
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  const toggleRef = useRef(toggle);
  useLayoutEffect(() => {
    close.current = onClose;
    toggleRef.current = toggle;
  });

  useLayoutEffect(() => {
    const popup = menuRef.current;
    if (!popup) return;
    const { width, height } = popup.getBoundingClientRect();
    const view = { width: window.innerWidth, height: window.innerHeight };
    const place = menuPosition({ x, y }, { width, height }, view);
    popup.style.left = `${place.x}px`;
    popup.style.top = `${place.y}px`;
    const firstItem = popup.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? popup;
    firstItem.focus({ preventScroll: true });
  }, [x, y]);

  useEffect(() => {
    const dismiss = () => close.current();
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node) {
        if (menuRef.current?.contains(event.target)) return;
        if (toggleRef.current?.contains(event.target)) return;
      }
      dismiss();
    };
    // 菜单自己里面能滚（光标下的对象多的时候），那不算
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      dismiss();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, []);

  return createPortal(
    <div
      ref={menuRef}
      className={className ? `mg-menu-popup ${className}` : 'mg-menu-popup'}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      // 按菜单键打开时随后来的右键事件落在菜单上：不弹浏览器自己的菜单
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
          opener?.focus({ preventScroll: true });
        }
        if (event.key === 'Tab') onClose();
        moveFocus(event);
      }}
    >
      {children}
    </div>,
    container ?? document.body,
  );
}

/** 右键菜单里的一项。给了 `checked` 的是能打勾的项：前面是勾，图标放在名字前。 */
export function ContextMenuItem({
  icon,
  label,
  checked,
  disabled,
  title,
  onSelect,
  onActive,
}: {
  readonly icon?: IconName;
  readonly label: string;
  readonly checked?: boolean;
  readonly disabled?: boolean;
  /** 悬停时说的话，比如灰着的原因 */
  readonly title?: string | undefined;
  readonly onSelect: (event: MouseEvent<HTMLButtonElement>) => void;
  /** 鼠标移上来、焦点走到这一项上（`true`），离开（`false`） */
  readonly onActive?: (active: boolean) => void;
}) {
  const checkable = checked !== undefined;
  const picture = icon ? <Icon name={icon} size={12} /> : null;
  return (
    <button
      type="button"
      role={checkable ? 'menuitemcheckbox' : 'menuitem'}
      aria-checked={checkable ? checked : undefined}
      className="mg-menu-item"
      disabled={disabled}
      title={title}
      onClick={(event) => {
        if (!disabled) onSelect(event);
      }}
      {...(onActive
        ? {
            onPointerEnter: () => onActive(true),
            onPointerLeave: () => onActive(false),
            onFocus: () => onActive(true),
            onBlur: () => onActive(false),
          }
        : {})}
    >
      <span className="mg-menu-check">
        {checkable ? checked ? <Icon name="check" size={12} /> : null : picture}
      </span>
      {checkable ? picture : null}
      <span className="mg-menu-label">{label}</span>
    </button>
  );
}

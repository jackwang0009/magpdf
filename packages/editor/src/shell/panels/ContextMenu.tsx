import { Icon } from '@magpdf/ui';
import type { IconName } from '@magpdf/ui';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { menuPosition, submenuPosition } from './menuPosition';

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

/** 鼠标停在能展开的项上这么久，展开下一级 */
export const SUBMENU_OPEN_MS = 150;
/** 离开能展开的项以后下一级还留这么久：斜着移过去不会误关 */
export const SUBMENU_CLOSE_MS = 300;

/** 上下键在这些项之间走 */
const ITEMS = '[role="menuitem"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)';

/** 开着哪一项的下一级；同时只开一个 */
const SubmenuContext = createContext<{
  readonly open: string | null;
  readonly setOpen: (next: (now: string | null) => string | null) => void;
}>({ open: null, setOpen: () => undefined });

/**
 * 上下键走到这一级里的上一项、下一项（到头绕回去），Home、End 到第一项、最后一项。动了焦点返回 true。
 */
function moveFocus(event: KeyboardEvent<HTMLDivElement>): boolean {
  const level = event.currentTarget;
  const items = Array.from(level.querySelectorAll<HTMLButtonElement>(ITEMS)).filter(
    (item) => item.closest('[role="menu"]') === level,
  );
  if (items.length === 0) return false;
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
      return false;
  }
  event.preventDefault();
  // 菜单里能滚的那一段跟着滚到看得见
  items[next]!.focus();
  return true;
}

/**
 * 面板里的右键菜单：默认挂在 body 上，打开时焦点在第一个能点的项上，上下键在项之间走。点菜单外面、窗口缩放、
 * 菜单以外的地方滚动、按 Tab 都关掉；按 Esc 关掉并把焦点还给打开它的元素。能展开下一级的项见
 * {@link ContextSubmenu}。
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
  // 开着哪一项的下一级，连同当时菜单在哪：菜单换了地方（在另一行上又按了右键），原来开着的不算
  const at = `${x} ${y}`;
  const [submenu, setSubmenu] = useState<{ readonly at: string; readonly id: string | null }>({
    at,
    id: null,
  });
  const openSubmenu = submenu.at === at ? submenu.id : null;
  const setOpenSubmenu = (next: (now: string | null) => string | null) =>
    setSubmenu((now) => ({ at, id: next(now.at === at ? now.id : null) }));
  const close = useRef(onClose);
  const toggleRef = useRef(toggle);
  useLayoutEffect(() => {
    close.current = onClose;
    toggleRef.current = toggle;
  });

  // 打开时、里面的字变了大小跟着变（对象的名字刚读到）时摆一次
  const placed = useRef('');
  useLayoutEffect(() => {
    const popup = menuRef.current;
    if (!popup) return;
    const { width, height } = popup.getBoundingClientRect();
    const now = `${x} ${y} ${width} ${height}`;
    if (placed.current === now) return;
    placed.current = now;
    const view = { width: window.innerWidth, height: window.innerHeight };
    const place = menuPosition({ x, y }, { width, height }, view);
    popup.style.left = `${place.x}px`;
    popup.style.top = `${place.y}px`;
  });
  useLayoutEffect(() => {
    const popup = menuRef.current;
    const firstItem = popup?.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? popup;
    firstItem?.focus({ preventScroll: true });
  }, [x, y]);

  // 下一级收起来时焦点在它里面的话，元素没了焦点就掉到页面上、按键进不来了：拿回菜单上
  useLayoutEffect(() => {
    const popup = menuRef.current;
    if (popup && !popup.contains(document.activeElement)) popup.focus({ preventScroll: true });
  }, [openSubmenu]);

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
      // 菜单自己滚了，下一级对不上父项了：收起来
      onScroll={() => setOpenSubmenu(() => null)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
          opener?.focus({ preventScroll: true });
        }
        if (event.key === 'Tab') onClose();
        if (moveFocus(event)) setOpenSubmenu(() => null);
      }}
    >
      <SubmenuContext.Provider value={{ open: openSubmenu, setOpen: setOpenSubmenu }}>
        {children}
      </SubmenuContext.Provider>
    </div>,
    container ?? document.body,
  );
}

/**
 * 菜单里能展开下一级的一项：鼠标停 150 ms 展开、点一下立刻展开；离开以后留 300 ms，斜着移到下一级上不会关。→、
 * Enter 展开、焦点到第一项；←、Esc 只收这一级、焦点回到它。下一级贴着它右边，放不下翻到左边、往上挪，见
 * {@link submenuPosition}。
 */
export function ContextSubmenu({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  const id = useId();
  const { open, setOpen } = useContext(SubmenuContext);
  const opened = open === id;
  const item = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const cancel = () => clearTimeout(timer.current);
  const later = (delay: number, action: () => void) => {
    cancel();
    timer.current = setTimeout(action, delay);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  const collapse = () => {
    // 焦点在下一级里面：收起来前回到父项上
    if (popup.current?.contains(document.activeElement)) item.current?.focus();
    setOpen((now) => (now === id ? null : now));
  };
  const expand = (focus: boolean) => {
    cancel();
    flushSync(() => setOpen(() => id));
    if (focus) {
      popup.current?.querySelector<HTMLButtonElement>(ITEMS)?.focus({ preventScroll: true });
    }
  };

  useLayoutEffect(() => {
    const menu = item.current?.closest('[role="menu"]');
    if (!opened || !menu || !item.current || !popup.current) return;
    const { left, right } = menu.getBoundingClientRect();
    const { top, bottom } = item.current.getBoundingClientRect();
    const { width, height } = popup.current.getBoundingClientRect();
    const place = submenuPosition(
      { left, right, top, bottom },
      { width, height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    popup.current.style.left = `${place.x}px`;
    popup.current.style.top = `${place.y}px`;
  }, [opened]);

  return (
    <div
      className="mg-submenu-wrap"
      onKeyDown={(event) => {
        const inside = popup.current?.contains(event.target as Node) === true;
        if (!inside && event.key === 'ArrowRight') expand(true);
        else if (opened && (event.key === 'ArrowLeft' || event.key === 'Escape')) {
          cancel();
          item.current?.focus();
          collapse();
        } else return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <button
        ref={item}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={opened}
        className="mg-menu-item"
        // 键盘点的（Enter、空格）焦点进下一级
        onClick={(event) => expand(event.detail === 0)}
        onPointerEnter={() => {
          if (opened) cancel();
          else later(SUBMENU_OPEN_MS, () => expand(false));
        }}
        onPointerLeave={() => {
          if (opened) later(SUBMENU_CLOSE_MS, collapse);
          else cancel();
        }}
      >
        <span className="mg-menu-check" />
        <span className="mg-menu-label">{label}</span>
        <span className="mg-menu-key">
          <Icon name="caretRight" size={12} />
        </span>
      </button>
      {opened ? (
        <div
          ref={popup}
          className="mg-menu-popup mg-submenu-flyout"
          role="menu"
          aria-label={label}
          tabIndex={-1}
          onPointerEnter={cancel}
          onPointerLeave={() => later(SUBMENU_CLOSE_MS, collapse)}
          onKeyDown={(event) => {
            // 上下键、Home、End 在这一级里走，别传到外面那一级
            if (moveFocus(event)) event.stopPropagation();
          }}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** 右键菜单里的一项。给了 `checked` 的是能打勾的项：前面是勾，图标放在名字前。 */
export function ContextMenuItem({
  icon,
  label,
  shortcut,
  checked,
  disabled,
  title,
  onSelect,
  onActive,
}: {
  readonly icon?: IconName;
  readonly label: string;
  /** 现在的快捷键（右边小字，写法同菜单栏），没有就不给 */
  readonly shortcut?: string | undefined;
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
      {shortcut ? <span className="mg-menu-key">{shortcut}</span> : null}
    </button>
  );
}

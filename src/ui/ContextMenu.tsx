import { createSignal, For, Match, onCleanup, onMount, Switch } from 'solid-js';
import { Portal } from 'solid-js/web';

// A small right-click menu, drawn at the pointer and kept inside the window. It closes on a
// click elsewhere, Escape, scrolling, resizing or the window losing focus.

export type MenuItem =
  | { kind: 'check'; label: string; checked: boolean; onChange: (checked: boolean) => void }
  | { kind: 'action'; label: string; disabled?: boolean; onSelect: () => void }
  | { kind: 'separator' };

export interface ContextMenuProps {
  x: number;
  y: number;
  items: readonly MenuItem[];
  label: string;
  onClose: () => void;
}

export default function ContextMenu(props: ContextMenuProps) {
  let menu!: HTMLDivElement;
  const [position, setPosition] = createSignal({ left: props.x, top: props.y });

  const buttons = () => [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];

  onMount(() => {
    const rect = menu.getBoundingClientRect();
    setPosition({
      left: Math.max(0, Math.min(props.x, window.innerWidth - rect.width - 4)),
      top: Math.max(0, Math.min(props.y, window.innerHeight - rect.height - 4)),
    });
    buttons()[0]?.focus();

    const close = () => props.onClose();
    const onPointerDown = (event: PointerEvent) => {
      if (!menu.contains(event.target as Node)) close();
    };
    // Capture, so a scroll inside any element (the table) closes it too.
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    onCleanup(() => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    });
  });

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      props.onClose();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const list = buttons();
      if (list.length === 0) return;
      const at = list.indexOf(document.activeElement as HTMLButtonElement);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      list[(at + step + list.length) % list.length].focus();
    } else if (event.key === 'Tab') {
      props.onClose();
    }
  }

  return (
    <Portal>
      <div
        ref={menu}
        class="context-menu"
        role="menu"
        aria-label={props.label}
        style={{ left: `${position().left}px`, top: `${position().top}px` }}
        onKeyDown={onKeyDown}
        onContextMenu={(event) => event.preventDefault()}
      >
        <For each={props.items}>
          {(item) => (
            <Switch>
              <Match when={item.kind === 'separator'}>
                <div class="menu-separator" role="separator" />
              </Match>
              <Match when={item.kind === 'check' && item}>
                {(check) => (
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={check().checked}
                    class="menu-item"
                    onClick={() => {
                      check().onChange(!check().checked);
                      props.onClose();
                    }}
                  >
                    <span class="menu-check" aria-hidden="true">
                      {check().checked ? '✓' : ''}
                    </span>
                    {check().label}
                  </button>
                )}
              </Match>
              <Match when={item.kind === 'action' && item}>
                {(action) => (
                  <button
                    type="button"
                    role="menuitem"
                    class="menu-item"
                    disabled={action().disabled}
                    onClick={() => {
                      action().onSelect();
                      props.onClose();
                    }}
                  >
                    <span class="menu-check" aria-hidden="true" />
                    {action().label}
                  </button>
                )}
              </Match>
            </Switch>
          )}
        </For>
      </div>
    </Portal>
  );
}

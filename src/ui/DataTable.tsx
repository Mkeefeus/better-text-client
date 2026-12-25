import { createMemo, For, Show } from 'solid-js';
import type { JSX } from 'solid-js';
import { createVirtualizer } from '@tanstack/solid-virtual';
import type { SortDir } from '../state/filtering';
import { SortButton } from './FilterControls';

// The table used by the Hints, History and Checks tabs: virtualized, with fixed-height
// single-line rows (long text is cut off with "…" and shown in full as a tooltip), so rows are
// never measured, and columns that size themselves to their longest text.

/** Every row is one line of this height. */
export const ROW_HEIGHT = 28;

/**
 * How wide a column is, in rem. `fixed` is for short known labels (a status pill, a check mark).
 * Otherwise the column shares the row with the other measured ones in proportion to its longest
 * `text`, never narrower than `min` (or its header). `max` limits how much one very long text can
 * weigh in that share; such text may then get "…".
 */
export type ColumnWidth<Row> = { fixed: number } | { min: number; max: number; text: (row: Row) => string };

export interface Column<Row, Key extends string> {
  header: string;
  /** The header's tooltip. */
  title?: string;
  /** Clicking the header sorts by this key. */
  sortKey: Key;
  width: ColumnWidth<Row>;
  cell: (row: Row) => JSX.Element;
  /** Classes for the cell element itself (on top of `cell`). */
  cellClass?: (row: Row) => string;
  /** The cell's tooltip, for text that may be cut off. */
  cellTitle?: (row: Row) => string;
}

export interface DataTableProps<Row, Key extends string> {
  columns: readonly Column<Row, Key>[];
  /** The rows to show, filtered and sorted. */
  rows: readonly Row[];
  /**
   * The rows the column widths are measured over: all of them, not only the filtered ones, so
   * filtering and searching never make the columns jump. Kept up to date incrementally when the
   * same array grows (History's buffer is one array mutated in place).
   */
  measureRows: readonly Row[];
  sortKey: Key;
  sortDir: SortDir;
  onSort: (key: Key) => void;
  /** Shown in place of the table when there are no rows. */
  empty: JSX.Element;
  rowClass?: (row: Row) => string;
  /**
   * A right-click anywhere in the table: `row` is the row under the pointer, or undefined on the
   * header or empty space. The handler decides whether to prevent the default menu.
   */
  onContextMenu?: (row: Row | undefined, event: MouseEvent) => void;
  /** Receives the scroll element (History holds new rows back while it is scrolled). */
  ref?: (element: HTMLDivElement) => void;
  onScroll?: (element: HTMLDivElement) => void;
  /** Overlays inside the table's frame, such as History's "N new" button. */
  children?: JSX.Element;
}

/** A cell's left plus right padding (`.dt-row .cell`, `.th-button`), in rem. */
const CELL_PADDING_REM = 1.5;
/** Row text is 0.9rem (`.dt-row`); header text is 1rem and bold (`.th-button`). */
const ROW_FONT_REM = 0.9;
const HEADER_WEIGHT = 600;
/** Wide enough for the sort arrow a header gets when it is the active sort. */
const SORT_ARROW = ' ▼';
/** Measured widths kept; past this the cache starts over (rooms come and go). */
const CACHE_LIMIT = 50_000;

/**
 * Measures text with a canvas, which never touches the page's layout. Widths are cached per
 * string, and the cache is dropped when the font changes.
 */
function createTextMeasurer() {
  let context: CanvasRenderingContext2D | null | undefined;
  let font = '';
  const cache = new Map<string, number>();
  return (wanted: string) => {
    context ??= typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
    if (!context) return undefined;
    if (wanted !== font || cache.size > CACHE_LIMIT) {
      font = wanted;
      context.font = wanted;
      cache.clear();
    }
    const ctx = context;
    return (text: string): number => {
      let width = cache.get(text);
      if (width === undefined) {
        width = ctx.measureText(text).width;
        cache.set(text, width);
      }
      return width;
    };
  };
}

export default function DataTable<Row extends object, Key extends string>(props: DataTableProps<Row, Key>) {
  let scrollElement!: HTMLDivElement;

  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    get count() {
      return props.rows.length;
    },
    getScrollElement: () => scrollElement,
    estimateSize: () => ROW_HEIGHT,
    overscan: 15,
  });

  // --- Column widths ------------------------------------------------------------------

  const measureRow = createTextMeasurer();
  const measureHeader = createTextMeasurer();
  /**
   * The longest text per column so far. Only rows not seen before are measured, so a History
   * that grows by a few rows costs a few measurements; it starts over when the array is replaced
   * or gets shorter (trimmed, or another room), since the longest text may be gone.
   */
  let longest: number[] = [];
  let seen = new WeakSet<Row>();
  let seenArray: readonly Row[] | undefined;
  let seenLength = 0;
  let seenColumns: readonly Column<Row, Key>[] | undefined;
  let seenFont = '';

  const layout = createMemo(() => {
    const rows = props.measureRows;
    const columns = props.columns;
    rows.length; // Read, so a same-array update (signal with equals: false) still re-runs this.
    if (typeof window === 'undefined') return undefined;

    const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const family = getComputedStyle(document.body).fontFamily;
    const rowFont = `${ROW_FONT_REM * rootPx}px ${family}`;
    const measure = measureRow(rowFont);
    const measureBold = measureHeader(`${HEADER_WEIGHT} ${rootPx}px ${family}`);
    if (!measure || !measureBold) return undefined;

    if (rows !== seenArray || rows.length < seenLength || columns !== seenColumns || rowFont !== seenFont) {
      longest = columns.map(() => 0);
      seen = new WeakSet();
      seenArray = rows;
      seenColumns = columns;
      seenFont = rowFont;
    }
    seenLength = rows.length;
    for (const row of rows) {
      if (seen.has(row)) continue;
      seen.add(row);
      columns.forEach((column, index) => {
        if ('text' in column.width) longest[index] = Math.max(longest[index], measure(column.width.text(row)));
      });
    }

    const padding = CELL_PADDING_REM * rootPx;
    let minWidth = 0;
    const tracks = columns.map((column, index) => {
      const width = column.width;
      if ('fixed' in width) {
        minWidth += width.fixed * rootPx;
        return `${width.fixed}rem`;
      }
      const headerPx = Math.ceil(measureBold(column.header + SORT_ARROW) + padding) + 1;
      const min = Math.max(width.min * rootPx, headerPx);
      minWidth += min;
      // +1 so a fractional measurement never rounds into an ellipsis.
      const fit = Math.min(Math.ceil(longest[index] + padding) + 1, width.max * rootPx);
      // The width as a share (fr): measured columns split the row in proportion to their text,
      // as an ordinary table does, so each fits its text whenever the row is wide enough. The
      // minimum is only a floor: a column of short text ("—") must not get a share of the spare
      // width as if it were as long as its minimum.
      return `minmax(${Math.ceil(min)}px, ${fit}fr)`;
    });
    return { columns: tracks.join(' '), minWidth: `${Math.ceil(minWidth)}px` };
  });

  /** Before measuring (or without a canvas): each measured column takes an equal share. */
  const fallbackColumns = () =>
    props.columns.map((c) => ('fixed' in c.width ? `${c.width.fixed}rem` : `minmax(${c.width.min}rem, 1fr)`)).join(' ');

  return (
    <div
      class="dt-wrap"
      onContextMenu={(event) => {
        if (!props.onContextMenu) return;
        const element = (event.target as Element | null)?.closest?.('.dt-row');
        const index = element ? Number(element.getAttribute('data-index')) : NaN;
        props.onContextMenu(Number.isInteger(index) ? props.rows[index] : undefined, event);
      }}
    >
      <div
        class="dt-scroll"
        ref={(element) => {
          scrollElement = element;
          props.ref?.(element);
        }}
        onScroll={() => props.onScroll?.(scrollElement)}
      >
        <Show when={props.rows.length > 0} fallback={<p class="empty">{props.empty}</p>}>
          <div
            class="dt-inner"
            style={{
              '--dt-columns': layout()?.columns ?? fallbackColumns(),
              'min-width': layout()?.minWidth,
            }}
          >
            <div class="dt-head">
              <For each={props.columns}>
                {(column) => (
                  <div class="dt-hcell" title={column.title}>
                    <SortButton
                      active={props.sortKey === column.sortKey}
                      dir={props.sortDir}
                      onClick={() => props.onSort(column.sortKey)}
                    >
                      {column.header}
                    </SortButton>
                  </div>
                )}
              </For>
            </div>
            <div class="dt-body" style={{ height: `${virtualizer.getTotalSize()}px` }}>
              <For each={virtualizer.getVirtualItems()}>
                {(item) => {
                  const row = createMemo(() => props.rows[item.index]);
                  return (
                    <Show when={row()}>
                      {(r) => (
                        <div
                          class={props.rowClass ? `dt-row ${props.rowClass(r())}` : 'dt-row'}
                          data-index={item.index}
                          style={{ height: `${ROW_HEIGHT}px`, transform: `translateY(${item.start}px)` }}
                        >
                          <For each={props.columns}>
                            {(column) => (
                              <div
                                class={column.cellClass ? `cell ${column.cellClass(r())}` : 'cell'}
                                title={column.cellTitle?.(r())}
                              >
                                {column.cell(r())}
                              </div>
                            )}
                          </For>
                        </div>
                      )}
                    </Show>
                  );
                }}
              </For>
            </div>
          </div>
        </Show>
      </div>
      {props.children}
    </div>
  );
}

import { createSignal, createMemo, onMount, Show } from 'solid-js';
import { status } from '../state/connection';
import { compareText, matchesClass, searchTerms } from '../state/filtering';
import {
  history,
  historyClass,
  historyFiltersActive,
  historyFinder,
  historyMineOnly,
  historyReceiver,
  historySearch,
  historySortDir,
  historySortKey,
  newestSeq,
  resetHistoryFilters,
  setHistoryClass,
  setHistoryFinder,
  setHistoryMineOnly,
  setHistoryReceiver,
  setHistorySearch,
  setHistorySortDir,
  setHistorySortKey,
} from '../state/history';
import type { HistorySortKey } from '../state/history';
import { itemClass } from '../state/style';
import type { HistoryRow } from '../state/types';
import DataTable, { ROW_HEIGHT } from './DataTable';
import type { Column } from './DataTable';
import { ItemTypeSelect, PlayerSelect } from './FilterControls';

function compareBy(key: HistorySortKey): (a: HistoryRow, b: HistoryRow) => number {
  switch (key) {
    case 'item':
      return (a, b) => compareText(a.itemName, b.itemName);
    case 'location':
      return (a, b) => compareText(a.locationName, b.locationName);
    case 'finder':
      return (a, b) => compareText(a.finderName, b.finderName);
    case 'receiver':
      return (a, b) => compareText(a.receiverName, b.receiverName);
    default:
      return (a, b) => a.time - b.time || a.seq - b.seq;
  }
}

const TIME_TITLES = {
  exact: 'Seen as it happened.',
  estimated:
    'Estimated: found while this client was not connected. It is placed in that gap, after the items this player had received before it and before the ones received after it, which is their real order.',
  unknown:
    'Found at a time that is not known: before this client first connected to the room, or while it was away with nothing recorded to place it by.',
} as const;

const COLUMNS: readonly Column<HistoryRow, HistorySortKey>[] = [
  {
    header: 'Time',
    title:
      'When it was found. Exact for finds seen while connected; ≈ marks an estimate for finds made while this client was away; “earlier” means the time is not known.',
    sortKey: 'time',
    width: { min: 6, max: 12, text: (r) => r.timeLabel },
    cell: (r) => r.timeLabel,
    cellClass: (r) => `time ${r.timeKind}`,
    cellTitle: (r) => TIME_TITLES[r.timeKind],
  },
  {
    header: 'Item',
    sortKey: 'item',
    width: { min: 9, max: 26, text: (r) => r.itemName },
    cell: (r) => <span class={itemClass(r.itemFlags)}>{r.itemName}</span>,
    cellTitle: (r) => `${r.itemName} (${r.receiverGame})`,
  },
  {
    header: 'Location',
    sortKey: 'location',
    width: { min: 9, max: 32, text: (r) => r.locationName },
    cell: (r) => <span class="loc">{r.locationName}</span>,
    cellTitle: (r) => `${r.locationName} (${r.finderGame})`,
  },
  {
    header: 'Found in',
    sortKey: 'finder',
    width: { min: 6, max: 14, text: (r) => r.finderName },
    cell: (r) => r.finderName,
    cellClass: (r) => (r.fromMe ? 'p-self' : 'p-other'),
    cellTitle: (r) => r.finderName,
  },
  {
    header: 'For',
    sortKey: 'receiver',
    width: { min: 6, max: 14, text: (r) => r.receiverName },
    cell: (r) => r.receiverName,
    cellClass: (r) => (r.forMe ? 'p-self' : 'p-other'),
    cellTitle: (r) => r.receiverName,
  },
];

export default function HistoryView() {
  let searchElement!: HTMLInputElement;
  let scrollElement: HTMLDivElement | undefined;

  onMount(() => searchElement.focus());

  /**
   * While the user is scrolled away from the top, new rows are held back (rows with a higher
   * sequence number than this are hidden), so the row they are reading does not move. The
   * "N new" button releases them.
   */
  const [frozenSeq, setFrozenSeq] = createSignal<number | undefined>();
  const pending = () => {
    const frozen = frozenSeq();
    return frozen === undefined ? 0 : newestSeq() - frozen;
  };
  /** Oldest-first by time appends at the bottom, which never moves what is being read. */
  const canFreeze = () => !(historySortKey() === 'time' && historySortDir() === 'asc');

  const visible = createMemo(() => {
    const limit = frozenSeq();
    const terms = searchTerms(historySearch());
    const receiver = historyReceiver();
    const finder = historyFinder();
    const mine = historyMineOnly();
    const classF = historyClass();

    const rows = history().filter((row) => {
      if (limit !== undefined && row.seq > limit) return false;
      if (receiver && String(row.receiverSlot) !== receiver) return false;
      if (finder && String(row.finderSlot) !== finder) return false;
      if (mine && !row.forMe && !row.fromMe) return false;
      if (!matchesClass(row.itemFlags, classF)) return false;
      return terms.every((term) => row.search.includes(term));
    });

    const key = historySortKey();
    const descending = historySortDir() === 'desc';
    if (key === 'time') {
      // The history is kept in time order, so newest-first is just the reverse.
      return descending ? rows.reverse() : rows;
    }
    const compare = compareBy(key);
    return rows.sort((a, b) => (descending ? -1 : 1) * compare(a, b));
  });

  function onScroll(element: HTMLDivElement) {
    const top = element.scrollTop;
    if (frozenSeq() === undefined) {
      if (top > ROW_HEIGHT * 2 && canFreeze()) setFrozenSeq(newestSeq());
    } else if (top <= ROW_HEIGHT) {
      setFrozenSeq(undefined);
    }
  }

  function showNew() {
    setFrozenSeq(undefined);
    if (scrollElement) scrollElement.scrollTop = 0;
  }

  function toggleSort(key: HistorySortKey) {
    if (historySortKey() === key) {
      setHistorySortDir(historySortDir() === 'asc' ? 'desc' : 'asc');
    } else {
      setHistorySortKey(key);
      // Newest first is the useful way to read the time column; names read best A to Z.
      setHistorySortDir(key === 'time' ? 'desc' : 'asc');
    }
  }

  return (
    <div class="hist">
      {/* Reuses the Hints toolbar styles. */}
      <div class="hints-toolbar">
        <div class="search">
          <input
            ref={searchElement}
            type="search"
            value={historySearch()}
            onInput={(event) => setHistorySearch(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setHistorySearch('');
            }}
            placeholder="Search items, locations, players, games…  (all words must match)"
            aria-label="Search found items"
            spellcheck={false}
          />
        </div>

        <PlayerSelect
          label="For"
          title="Only items this player received (the “For” column)"
          value={historyReceiver()}
          onChange={setHistoryReceiver}
        />

        <PlayerSelect
          label="Found in"
          title="Only items that were in this player's world (the “Found in” column)"
          value={historyFinder()}
          onChange={setHistoryFinder}
        />

        <label class="check" title="Only items where you are the player who received it or the player who found it">
          <input
            type="checkbox"
            checked={historyMineOnly()}
            onChange={(event) => setHistoryMineOnly(event.currentTarget.checked)}
          />
          Only my items
        </label>

        <ItemTypeSelect value={historyClass()} onChange={setHistoryClass} />

        {/* Always rendered (just disabled) so the toolbar does not reflow when filters change. */}
        <button type="button" onClick={resetHistoryFilters} disabled={!historyFiltersActive()}>
          Reset filters
        </button>

        <div class="hint-meta">
          <span class="hint-count" aria-live="polite">
            {visible().length} of {history().length} items
          </span>
        </div>
      </div>

      {/* A fixed line, so it never shifts the table. */}
      <p class="hist-note">
        Finds seen while connected keep their real time, and the list is kept between runs. Finds made while this
        client was away are filled in when it reconnects, at an estimated time (≈): your own received and sent items
        always, other players’ only with the room link set at the top. Each player’s items stay in their real order.
      </p>

      <DataTable
        columns={COLUMNS}
        rows={visible()}
        measureRows={history()}
        sortKey={historySortKey()}
        sortDir={historySortDir()}
        onSort={toggleSort}
        ref={(element) => (scrollElement = element)}
        onScroll={onScroll}
        empty={
          history().length > 0
            ? 'No items match these filters.'
            : status() === 'connected'
              ? 'No items found yet. New finds show up here as they happen.'
              : 'Connect to a room to see found items.'
        }
      >
        <Show when={pending() > 0}>
          <button type="button" class="hist-pill" onClick={showNew}>
            ↑ {pending()} new
          </button>
        </Show>
      </DataTable>
    </div>
  );
}

import { createMemo, createSignal, onMount, Show } from 'solid-js';
import { chooseArchipelagoFolder, disableLogic, enableLogic, restartLogic } from '../adapter/logic';
import { status } from '../state/connection';
import { compareText, searchTerms } from '../state/filtering';
import { hiddenChecks, setCheckHidden, setShowHiddenChecks, showHiddenChecks } from '../state/hiddenChecks';
import { hints } from '../state/hints';
import {
  archipelagoPath,
  checksHideHints,
  checksSearch,
  checksShow,
  checksSortDir,
  checksSortKey,
  checkState,
  logicDetails,
  logicEnabled,
  logicResult,
  logicStatus,
  setChecksHideHints,
  setChecksSearch,
  setChecksShow,
  setChecksSortDir,
  setChecksSortKey,
  slotChecks,
  STATE_ORDER,
} from '../state/logic';
import type { CheckRow, CheckState, ChecksShow, ChecksSortKey } from '../state/logic';
import { itemClass, statusClass, statusLabel, statusRank } from '../state/style';
import type { HintRow } from '../state/types';
import ContextMenu from './ContextMenu';
import DataTable from './DataTable';
import type { Column } from './DataTable';

const STATE_LABELS: Record<CheckState, string> = {
  'in-logic': 'In logic',
  glitched: 'Glitched',
  'out-of-logic': 'Out of logic',
  unknown: '—',
  checked: 'Checked',
};

const STATE_TITLES: Record<CheckState, string> = {
  'in-logic': 'Reachable with the items you have, according to Universal Tracker.',
  glitched: 'Reachable only with glitches (the game’s glitched logic).',
  'out-of-logic': 'Not reachable yet with the items you have.',
  unknown: 'Not known: in-logic tracking is off or not ready.',
  checked: 'Already checked.',
};

interface ShownRow {
  row: CheckRow;
  state: CheckState;
  name: string;
  region: string;
  /**
   * Hidden by the user (right-click > Hide); only listed when "Show hidden checks" is on, and left
   * out of every count but the Hidden one. Never true for a checked location.
   */
  hidden: boolean;
  /** The hint for the item at this location, if anyone has one. */
  hint: HintRow | undefined;
}

function hintTitle(hint: HintRow): string {
  return `${hint.receiverName}’s ${hint.itemName} (${hint.receiverGame})`;
}

function itemText(hint: HintRow): string {
  return `${hint.receiverName}’s ${hint.itemName}`;
}

const COLUMNS: readonly Column<ShownRow, ChecksSortKey>[] = [
  {
    header: 'Logic',
    title: 'In logic first, then glitched, then out of logic, then checked',
    sortKey: 'status',
    width: { fixed: 7 },
    cell: (s) => STATE_LABELS[s.state],
    cellClass: (s) => `ck-${s.state}`,
    cellTitle: (s) => STATE_TITLES[s.state],
  },
  {
    header: 'Location',
    sortKey: 'location',
    width: { min: 12, max: 32, text: (s) => s.name },
    cell: (s) => <span class="loc">{s.name}</span>,
    cellTitle: (s) => s.name,
  },
  {
    header: 'Region',
    title: 'The region the location is in, from the game’s logic',
    sortKey: 'region',
    width: { min: 8, max: 18, text: (s) => s.region || '—' },
    cell: (s) => s.region || '—',
    cellTitle: (s) => s.region,
  },
  {
    header: 'Item',
    title: 'The item at this location, if someone has a hint for it',
    sortKey: 'item',
    width: { min: 10, max: 26, text: (s) => (s.hint ? itemText(s.hint) : '—') },
    cell: (s) => (s.hint ? <span class={itemClass(s.hint.itemFlags)}>{itemText(s.hint)}</span> : '—'),
    cellTitle: (s) => (s.hint ? hintTitle(s.hint) : ''),
  },
  {
    header: 'Status',
    title: 'The hint’s status: priority first, then unspecified, no priority, avoid, found',
    sortKey: 'hint',
    width: { fixed: 7 },
    cell: (s) =>
      s.hint ? <span class={`status-tag ${statusClass(s.hint.status)}`}>{statusLabel(s.hint.status)}</span> : '—',
  },
];

export default function ChecksView() {
  let searchElement!: HTMLInputElement;

  onMount(() => searchElement.focus());

  /**
   * The hints for items in our world, by location. Found ones included, so a checked location
   * still shows what was there. One per location: a hint's key is finder and location.
   */
  const hintsHere = createMemo(() => {
    const map = new Map<number, HintRow>();
    // Hidden means no row has a hint at all, so search and sorting cannot give one away either.
    if (checksHideHints()) return map;
    for (const hint of hints()) if (hint.fromMe) map.set(hint.locationId, hint);
    return map;
  });

  /** Every row with its state, display name, region and hint; rebuilt when the data changes, not per keystroke. */
  const all = createMemo(() => {
    const result = logicResult();
    const details = logicDetails();
    const byLocation = hintsHere();
    const hidden = hiddenChecks();
    return slotChecks().map((row): ShownRow & { text: string } => {
      const alias = details?.aliases.get(row.id);
      const region = details?.regions.get(row.id) ?? '';
      const name = alias ? `${row.name} (${alias})` : row.name;
      const hint = byLocation.get(row.id);
      return {
        row,
        state: checkState(row, result),
        name,
        region,
        hidden: !row.checked && hidden.has(row.id),
        hint,
        text: `${name}\u0000${region}\u0000${hint ? `${hint.receiverName}\u0000${hint.itemName}` : ''}`.toLowerCase(),
      };
    });
  });

  const counts = createMemo(() => {
    const tally: Record<CheckState, number> = { 'in-logic': 0, glitched: 0, 'out-of-logic': 0, unknown: 0, checked: 0 };
    let hidden = 0;
    for (const shown of all()) {
      if (shown.hidden) hidden++;
      else tally[shown.state]++;
    }
    return { ...tally, hidden, listed: all().length - hidden };
  });

  const visible = createMemo(() => {
    const terms = searchTerms(checksSearch());
    const show = checksShow();
    const withHidden = showHiddenChecks();
    const rows = all().filter((shown) => {
      if (shown.hidden && !withHidden) return false;
      if (show === 'open' && shown.state === 'checked') return false;
      if (show === 'in-logic' && shown.state !== 'in-logic') return false;
      if (show === 'out-of-logic' && shown.state !== 'out-of-logic' && shown.state !== 'glitched') return false;
      if (show === 'checked' && shown.state !== 'checked') return false;
      return terms.every((term) => shown.text.includes(term));
    });
    const key = checksSortKey();
    const sign = checksSortDir() === 'desc' ? -1 : 1;
    const byName = (a: ShownRow, b: ShownRow) => compareText(a.name, b.name);
    const compare =
      key === 'location'
        ? byName
        : key === 'region'
          ? (a: ShownRow, b: ShownRow) => compareText(a.region, b.region) || byName(a, b)
          : key === 'item'
            ? (a: ShownRow, b: ShownRow) => compareText(a.hint?.itemName ?? '', b.hint?.itemName ?? '') || byName(a, b)
            : key === 'hint'
              ? (a: ShownRow, b: ShownRow) =>
                  statusRank(a.hint?.status ?? 0) - statusRank(b.hint?.status ?? 0) || byName(a, b)
              : (a: ShownRow, b: ShownRow) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || byName(a, b);
    // Sorted by item or hint, rows without a hint go last in either direction.
    const byHintFirst = key === 'item' || key === 'hint';
    return rows.sort(
      (a, b) => (byHintFirst ? Number(!a.hint) - Number(!b.hint) : 0) || sign * compare(a, b),
    );
  });

  function toggleSort(key: ChecksSortKey) {
    if (checksSortKey() === key) setChecksSortDir(checksSortDir() === 'asc' ? 'desc' : 'asc');
    else {
      setChecksSortKey(key);
      setChecksSortDir('asc');
    }
  }

  // The right-click menu on a row: where it is, and the row it was opened on.
  const [menu, setMenu] = createSignal<{ x: number; y: number; row: ShownRow }>();
  function openMenu(row: ShownRow | undefined, event: MouseEvent) {
    if (!row) return;
    event.preventDefault();
    setMenu({ x: event.clientX, y: event.clientY, row });
  }

  /** Rows listed, hidden ones left out (they only count towards Hidden). */
  const visibleCount = createMemo(() => visible().reduce((n, shown) => n + Number(!shown.hidden), 0));

  const phase = () => logicStatus().phase;
  const hasResult = () => logicResult() !== undefined;
  const count = (state: CheckState) => (hasResult() ? String(counts()[state]) : '—');

  return (
    <div class="checks">
      {/* Fixed height: status changes never move the list. */}
      <div class="logic-bar">
        <div class="logic-lines">
          <p class="logic-counts" aria-live="polite">
            <span class="ck-in-logic">In logic {count('in-logic')}</span>
            <Show when={logicDetails()?.glitches}>
              <span class="ck-glitched">Glitched {count('glitched')}</span>
            </Show>
            <span class="ck-out-of-logic">Out of logic {count('out-of-logic')}</span>
            <span>
              Checked {counts().checked} of {counts().listed}
            </span>
            <Show when={counts().hidden > 0}>
              <span class="ck-hidden" title="Locations you hid (right-click > Hide). Not counted anywhere else.">
                Hidden {counts().hidden}
              </span>
            </Show>
          </p>
          <p
            class={`logic-message phase-${phase()}`}
            classList={{ 'has-warning': Boolean(logicStatus().warning) }}
            title={[logicStatus().message, logicStatus().warning, logicStatus().detail].filter(Boolean).join('\n\n')}
          >
            <Show
              when={phase() !== 'off'}
              fallback={
                <>
                  See which checks are in logic, worked out by Universal Tracker in your Archipelago install. Turning
                  it on adds better_text_client_logic.apworld to Archipelago’s custom_worlds folder.
                </>
              }
            >
              {/* A warning takes the line's place (the message is in the tooltip): it matters more. */}
              {logicStatus().warning ?? logicStatus().message}
              <Show when={logicResult()?.errors[0]}>{(error) => <> Universal Tracker: {error()}</>}</Show>
            </Show>
          </p>
        </div>
        <div class="logic-actions">
          <Show when={phase() !== 'unavailable'}>
            <Show when={!logicEnabled()}>
              <button type="button" class="primary" onClick={() => void enableLogic()}>
                Turn on
              </button>
            </Show>
            <Show when={logicEnabled() && (phase() === 'failed' || phase() === 'stopped')}>
              <button type="button" onClick={() => void restartLogic()}>
                Restart
              </button>
            </Show>
            <button
              type="button"
              onClick={() => void chooseArchipelagoFolder()}
              title={archipelagoPath() ? `Archipelago: ${archipelagoPath()}` : 'Choose the folder Archipelago is installed in'}
            >
              {archipelagoPath() ? 'Change folder…' : 'Choose folder…'}
            </button>
            <Show when={logicEnabled()}>
              <button type="button" onClick={() => void disableLogic()}>
                Turn off
              </button>
            </Show>
          </Show>
        </div>
      </div>

      <div class="hints-toolbar">
        <div class="search">
          <input
            ref={searchElement}
            type="search"
            value={checksSearch()}
            onInput={(event) => setChecksSearch(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setChecksSearch('');
            }}
            placeholder="Search locations, regions and hinted items…  (all words must match)"
            aria-label="Search your checks"
            spellcheck={false}
          />
        </div>
        <label>
          Show
          <select value={checksShow()} onChange={(event) => setChecksShow(event.currentTarget.value as ChecksShow)}>
            <option value="open">Not checked</option>
            <option value="in-logic">In logic</option>
            <option value="out-of-logic">Out of logic</option>
            <option value="checked">Checked</option>
            <option value="all">All</option>
          </select>
        </label>
        <label class="check" title="Show “—” in the Item and Status columns for every location">
          <input
            type="checkbox"
            checked={checksHideHints()}
            onChange={(event) => setChecksHideHints(event.currentTarget.checked)}
          />
          Hide hints
        </label>
        <label class="check" title="List the locations you hid (right-click a location to hide or unhide it)">
          <input
            type="checkbox"
            checked={showHiddenChecks()}
            onChange={(event) => setShowHiddenChecks(event.currentTarget.checked)}
          />
          Show hidden checks
        </label>
        <div class="hint-meta">
          <span class="hint-count" aria-live="polite">
            {visibleCount()} of {counts().listed} locations
          </span>
        </div>
      </div>

      <DataTable
        columns={COLUMNS}
        rows={visible()}
        measureRows={all()}
        sortKey={checksSortKey()}
        sortDir={checksSortDir()}
        onSort={toggleSort}
        rowClass={(shown) => (shown.hidden ? 'ck-hidden-row' : '')}
        onContextMenu={openMenu}
        empty={
          slotChecks().length > 0
            ? 'No locations match these filters.'
            : status() === 'connected'
              ? 'This slot has no locations.'
              : 'Connect to a room to see your checks.'
        }
      />

      <Show when={menu()}>
        {(open) => (
          <ContextMenu
            x={open().x}
            y={open().y}
            label="Check"
            onClose={() => setMenu(undefined)}
            items={[
              open().row.hidden
                ? { kind: 'action', label: 'Unhide', onSelect: () => setCheckHidden(open().row.row.id, false) }
                : {
                    kind: 'action',
                    label: 'Hide',
                    // A checked location cannot be hidden: it is done.
                    disabled: open().row.row.checked,
                    onSelect: () => setCheckHidden(open().row.row.id, true),
                  },
            ]}
          />
        )}
      </Show>
    </div>
  );
}

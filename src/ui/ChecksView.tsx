import { createMemo, For, onMount, Show } from 'solid-js';
import { createVirtualizer } from '@tanstack/solid-virtual';
import { chooseArchipelagoFolder, disableLogic, enableLogic, restartLogic } from '../adapter/logic';
import { status } from '../state/connection';
import { compareText, searchTerms } from '../state/filtering';
import { hints } from '../state/hints';
import {
  archipelagoPath,
  checksSearch,
  checksShow,
  checksSortDir,
  checksSortKey,
  checkState,
  logicDetails,
  logicEnabled,
  logicResult,
  logicStatus,
  setChecksSearch,
  setChecksShow,
  setChecksSortDir,
  setChecksSortKey,
  slotChecks,
  STATE_ORDER,
} from '../state/logic';
import type { CheckRow, CheckState, ChecksShow, ChecksSortKey } from '../state/logic';
import { SortButton } from './FilterControls';

/** Fixed row height, as on the History tab: single-line rows, so nothing is ever measured. */
const ROW_HEIGHT = 28;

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
  hinted: boolean;
}

export default function ChecksView() {
  let searchElement!: HTMLInputElement;
  let scrollElement!: HTMLDivElement;

  onMount(() => searchElement.focus());

  /** Our locations that someone has a hint for (and that are not found yet). */
  const hinted = createMemo(() => {
    const set = new Set<number>();
    for (const hint of hints()) if (hint.fromMe && !hint.found) set.add(hint.locationId);
    return set;
  });

  /** Every row with its state, display name and region; rebuilt when the data changes, not per keystroke. */
  const all = createMemo(() => {
    const result = logicResult();
    const details = logicDetails();
    const hintedNow = hinted();
    return slotChecks().map((row): ShownRow & { text: string } => {
      const alias = details?.aliases.get(row.id);
      const region = details?.regions.get(row.id) ?? '';
      const name = alias ? `${row.name} (${alias})` : row.name;
      return {
        row,
        state: checkState(row, result),
        name,
        region,
        hinted: hintedNow.has(row.id),
        text: `${name}\u0000${region}`.toLowerCase(),
      };
    });
  });

  const counts = createMemo(() => {
    const tally: Record<CheckState, number> = { 'in-logic': 0, glitched: 0, 'out-of-logic': 0, unknown: 0, checked: 0 };
    for (const shown of all()) tally[shown.state]++;
    return tally;
  });

  const visible = createMemo(() => {
    const terms = searchTerms(checksSearch());
    const show = checksShow();
    const rows = all().filter((shown) => {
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
          : (a: ShownRow, b: ShownRow) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || byName(a, b);
    return rows.sort((a, b) => sign * compare(a, b));
  });

  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    get count() {
      return visible().length;
    },
    getScrollElement: () => scrollElement,
    estimateSize: () => ROW_HEIGHT,
    overscan: 15,
  });

  function toggleSort(key: ChecksSortKey) {
    if (checksSortKey() === key) setChecksSortDir(checksSortDir() === 'asc' ? 'desc' : 'asc');
    else {
      setChecksSortKey(key);
      setChecksSortDir('asc');
    }
  }

  function HeaderCell(props: { key: ChecksSortKey; children: string; title?: string }) {
    return (
      <div class="hist-hcell" title={props.title}>
        <SortButton active={checksSortKey() === props.key} dir={checksSortDir()} onClick={() => toggleSort(props.key)}>
          {props.children}
        </SortButton>
      </div>
    );
  }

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
              Checked {counts().checked} of {slotChecks().length}
            </span>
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
            placeholder="Search locations and regions…  (all words must match)"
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
        <div class="hint-meta">
          <span class="hint-count" aria-live="polite">
            {visible().length} of {slotChecks().length} locations
          </span>
        </div>
      </div>

      <div class="hist-wrap">
        <div class="hist-scroll" ref={scrollElement}>
          <Show
            when={visible().length > 0}
            fallback={
              <p class="empty">
                {slotChecks().length > 0
                  ? 'No locations match these filters.'
                  : status() === 'connected'
                    ? 'This slot has no locations.'
                    : 'Connect to a room to see your checks.'}
              </p>
            }
          >
            <div class="hist-inner checks-inner">
              <div class="hist-head checks-grid">
                <HeaderCell key="status" title="In logic first, then glitched, then out of logic, then checked">
                  Status
                </HeaderCell>
                <HeaderCell key="location">Location</HeaderCell>
                <HeaderCell key="region" title="The region the location is in, from the game’s logic">
                  Region
                </HeaderCell>
              </div>
              <div class="hist-body" style={{ height: `${virtualizer.getTotalSize()}px` }}>
                <For each={virtualizer.getVirtualItems()}>
                  {(item) => {
                    const shown = createMemo(() => visible()[item.index]);
                    return (
                      <div
                        class="hist-row checks-grid"
                        style={{ height: `${ROW_HEIGHT}px`, transform: `translateY(${item.start}px)` }}
                      >
                        <Show when={shown()}>
                          {(s) => (
                            <>
                              <div class={`cell ck-${s().state}`} title={STATE_TITLES[s().state]}>
                                {STATE_LABELS[s().state]}
                                <Show when={s().hinted && s().state !== 'checked'}>
                                  <span class="ck-hinted" title="Someone has a hint for the item here">
                                    {' '}
                                    · hinted
                                  </span>
                                </Show>
                              </div>
                              <div class="cell" title={s().name}>
                                <span class="loc">{s().name}</span>
                              </div>
                              <div class="cell" title={s().region}>
                                {s().region || '—'}
                              </div>
                            </>
                          )}
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </div>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}

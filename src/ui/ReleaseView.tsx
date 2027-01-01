import { createMemo, createSignal, For, Show } from 'solid-js';
import { adminLogin, gameLocations, releaseLocations } from '../adapter/archipelago';
import { roster, status } from '../state/connection';
import { compareText } from '../state/filtering';
import { slotChecks } from '../state/logic';
import {
  adminError,
  isAdmin,
  parseReleaseList,
  releaseRun,
  releaseSlot,
  releaseText,
  setReleaseSlot,
  setReleaseText,
  stopRelease,
} from '../state/release';

/** Names shown per line of the summary; the rest are only counted. */
const NAMES_SHOWN = 20;

function names(list: readonly string[]): string {
  const shown = list.slice(0, NAMES_SHOWN).join(', ');
  return list.length > NAMES_SHOWN ? `${shown} and ${list.length - NAMES_SHOWN} more` : shown;
}

const plural = (count: number) => `${count} ${count === 1 ? 'location' : 'locations'}`;

export default function ReleaseView() {
  // Never stored, and gone when the tab is left.
  const [password, setPassword] = createSignal('');

  const connected = () => status() === 'connected';
  const running = () => releaseRun()?.phase === 'running';

  /** Real players, you first, then alphabetically. */
  const players = createMemo(() =>
    roster()
      .filter((player) => !player.isGroup)
      .sort((a, b) => Number(b.isMe) - Number(a.isMe) || compareText(a.name, b.name)),
  );
  const target = createMemo(() => players().find((p) => p.slot === releaseSlot()) ?? players().find((p) => p.isMe));

  const locations = createMemo(() => {
    const player = target();
    if (!player) return [];
    return player.isMe ? slotChecks() : gameLocations(player.slot);
  });
  const list = createMemo(() => parseReleaseList(releaseText(), locations()));

  const canRelease = () => connected() && isAdmin() && !running() && list().matched.length > 0;

  function login(event: SubmitEvent) {
    event.preventDefault();
    if (!password()) return;
    adminLogin(password());
    setPassword('');
  }

  function release() {
    const player = target();
    if (player && canRelease()) releaseLocations(player.slot, player.name, list());
  }

  return (
    <div class="release">
      <p class="release-note">
        Sends the items of these locations as if they had been checked. This cannot be undone. It needs the room’s
        admin password, and the server takes one location at a time, so the room sees one chat line for each.
      </p>

      <form class="release-row" onSubmit={login}>
        <Show when={!isAdmin()} fallback={<span class="release-admin">Logged in as admin</span>}>
          <input
            type="password"
            value={password()}
            onInput={(event) => setPassword(event.currentTarget.value)}
            placeholder="Admin password"
            aria-label="Admin password"
            autocomplete="off"
            disabled={!connected()}
          />
          <button type="submit" disabled={!connected() || !password()}>
            Log in
          </button>
          <span class="release-error" aria-live="polite">
            {adminError()}
          </span>
        </Show>
      </form>

      <label class="release-row">
        Player
        <select
          disabled={running() || !target()}
          onChange={(event) => setReleaseSlot(Number(event.currentTarget.value))}
        >
          <For each={players()}>
            {(player) => (
              <option value={String(player.slot)} selected={player.slot === target()?.slot}>
                {player.name}
                {player.isMe ? ' (you)' : ''} · {player.game}
              </option>
            )}
          </For>
        </select>
      </label>

      <textarea
        value={releaseText()}
        onInput={(event) => setReleaseText(event.currentTarget.value)}
        disabled={running()}
        placeholder="One location per line: its exact name, or its id"
        aria-label="Locations to release, one per line"
        spellcheck={false}
      />

      <div class="release-row">
        <button type="button" class="primary" disabled={!canRelease()} onClick={release}>
          Release {plural(list().matched.length)}
          {target() ? ` for ${target()!.name}` : ''}
        </button>
        <Show when={running()}>
          <button type="button" onClick={() => stopRelease('')}>
            Stop
          </button>
        </Show>
        <Show when={!connected()}>
          <span>Connect to a room first.</span>
        </Show>
      </div>

      <div class="release-summary" aria-live="polite">
        <Show when={connected() && !running() && list().unknown.length > 0}>
          <p class="release-error">
            Not recognised, will be left out ({list().unknown.length}): {names(list().unknown)}
          </p>
        </Show>
        <Show when={!running() && list().checked.length > 0}>
          <p>
            Already checked, will be left out ({list().checked.length}): {names(list().checked)}
          </p>
        </Show>
        <Show when={releaseRun()}>
          {(run) => (
            <>
              <p>
                {run().phase === 'running' ? 'Releasing' : run().phase === 'done' ? 'Finished' : 'Stopped'}:{' '}
                {run().released} of {plural(run().total)} released for {run().player}. {run().message}
              </p>
              <Show when={run().skipped.length > 0}>
                <p>
                  Nothing was sent for {run().skipped.length} (already checked, or not in that player’s world):{' '}
                  {names(run().skipped)}
                </p>
              </Show>
              <Show when={run().phase === 'stopped'}>
                <p>The locations that were not confirmed are back in the list.</p>
              </Show>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}

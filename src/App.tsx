import { Match, onMount, Switch } from 'solid-js';
import { initLogic } from './adapter/logic';
import ChecksView from './ui/ChecksView';
import ConnectBar from './ui/ConnectBar';
import CommandInput from './ui/CommandInput';
import HintsView from './ui/HintsView';
import HistoryView from './ui/HistoryView';
import LogView from './ui/LogView';
import ReleaseView from './ui/ReleaseView';
import RoomLinkBar from './ui/RoomLinkBar';
import StatsView from './ui/StatsView';
import { clearMessages, messages } from './state/messages';
import { setTab, tab } from './state/tabs';
import './App.css';

function App() {
  onMount(initLogic);

  return (
    <div class="app">
      <header>
        <ConnectBar />
        <RoomLinkBar />
      </header>

      <nav class="tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'log'}
          classList={{ active: tab() === 'log' }}
          onClick={() => setTab('log')}
        >
          Log
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'hints'}
          classList={{ active: tab() === 'hints' }}
          onClick={() => setTab('hints')}
        >
          Hints
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'history'}
          classList={{ active: tab() === 'history' }}
          onClick={() => setTab('history')}
        >
          History
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'checks'}
          classList={{ active: tab() === 'checks' }}
          onClick={() => setTab('checks')}
        >
          Checks
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'stats'}
          classList={{ active: tab() === 'stats' }}
          onClick={() => setTab('stats')}
        >
          Stats
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'release'}
          classList={{ active: tab() === 'release' }}
          onClick={() => setTab('release')}
        >
          Release
        </button>

        {/* Always in the layout (hidden, not removed, on the Hints tab) so the tab bar never shifts. */}
        <button
          type="button"
          class="tab-action"
          classList={{ hidden: tab() !== 'log' }}
          onClick={clearMessages}
          disabled={messages().length === 0}
          title="Remove all messages from the log"
        >
          Clear log
        </button>
      </nav>

      <main class="content">
        {/* Only the active tab is mounted: a hidden virtualized list would measure zero-height rows. */}
        <Switch>
          <Match when={tab() === 'log'}>
            <LogView />
          </Match>
          <Match when={tab() === 'hints'}>
            <HintsView />
          </Match>
          <Match when={tab() === 'history'}>
            <HistoryView />
          </Match>
          <Match when={tab() === 'checks'}>
            <ChecksView />
          </Match>
          <Match when={tab() === 'stats'}>
            <StatsView />
          </Match>
          <Match when={tab() === 'release'}>
            <ReleaseView />
          </Match>
        </Switch>
      </main>

      <CommandInput />
    </div>
  );
}

export default App;

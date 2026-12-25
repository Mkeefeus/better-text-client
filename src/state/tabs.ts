import { createSignal } from 'solid-js';

export type Tab = 'log' | 'hints' | 'history' | 'checks' | 'stats';

/** The open tab. Module level so components outside the tab bar (the chat input) can switch it. */
export const [tab, setTab] = createSignal<Tab>('log');

// @vitest-environment happy-dom
import { render } from 'solid-js/web';
import { afterEach, expect, it, vi } from 'vitest';

import { ReadingMenu } from './ReadingMenu';

vi.mock('@/lib/log', () => ({ logError: vi.fn() }));
vi.mock('@/tauri/capabilities', () => ({ invokeAction: vi.fn() }));

const host = document.createElement('div');
const [undef] = [] as undefined[];
let dispose: (() => void) | undefined = undef;

afterEach(() => {
  if (dispose) {
    dispose();
  }
  host.replaceChildren();
});

// Mainboard: a readout with a menu shows an arrow after its value, so it reads as clickable.
it('shows a menu arrow after the readout', () => {
  dispose = render(
    () => (
      <ReadingMenu
        actionId='rov.poeLimit.set'
        options={[{ value: 'auto', label: (): string => 'Auto' }]}
        selected={() => 'auto'}
        preview={() => false}
        title={() => 'PoE type'}
      >
        <span class='readout'>T4</span>
      </ReadingMenu>
    ),
    host,
  );
  expect(
    host.querySelector('button > .readout + .overlay-reading-menu-arrow[aria-hidden="true"]'),
  ).not.toBeNull();
});

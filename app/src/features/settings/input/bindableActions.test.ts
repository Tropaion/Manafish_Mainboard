import { expect, it } from 'vitest';

import { isBindableAction } from './bindableActions';

it('offers custom actions and the mainboard ESC power switch for binding', () => {
  expect(isBindableAction({ id: 'dispenser.dispense', inputType: 'none' })).toBe(true);
  expect(isBindableAction({ id: 'rov.escPower.on', inputType: 'none' })).toBe(true);
  expect(isBindableAction({ id: 'rov.escPower.off', inputType: 'none' })).toBe(true);
});

it('keeps the other built-in controls and valued actions unbindable', () => {
  expect(isBindableAction({ id: 'rov.photo.capture', inputType: 'none' })).toBe(false);
  expect(isBindableAction({ id: 'rov.depthHold.toggle', inputType: 'none' })).toBe(false);
  expect(isBindableAction({ id: 'rov.desiredDepth.set', inputType: 'number' })).toBe(false);
  expect(isBindableAction({ id: 'rov.escPower.on', inputType: 'boolean' })).toBe(false);
  expect(isBindableAction({ id: 'dispenser.amount', inputType: 'number' })).toBe(false);
});

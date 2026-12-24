import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MonitorsContext, type MonitorsLayout } from '@/contexts/MonitorsContext';
import { WindowActionsContext } from '@/contexts/WindowManagerContext';
import type { WindowActions } from '@/hooks/useWindows';
import { setScreenRect, type Monitor } from '@/lib/monitors';
import { PasskeyPrompt } from './PasskeyPrompt';
import { PasswordAutofillHost } from './PasswordAutofillHost';

// A page's place, in the viewport: on the primary monitor, which is below another.
const PAGE = { left: 100, top: 1200, width: 1000, height: 600 };
vi.mock('./guestBox', () => ({ useGuestBox: (wcId: number | null) => (wcId === null ? null : PAGE) }));

const above = { id: 'a', name: 'TV', x: 0, y: 0, width: 1600, height: 1000, primary: false } as Monitor;
const primary = { id: 'b', name: 'Laptop', x: 40, y: 1000, width: 1500, height: 1000, primary: true } as Monitor;
const layout: MonitorsLayout = {
  monitors: [above, primary],
  primary,
  width: 1600,
  height: 2000,
  screen: { x: 0, y: 0, width: 1600, height: 2000 },
  ready: true,
  assistantArea: null,
};

/** Where an element is in the viewport, fixed ones starting at the primary monitor (MonitorsProvider). */
function placeOf(el: HTMLElement): { left: number; top: number } {
  let left = 0;
  let top = 0;
  for (let at: HTMLElement | null = el; at; at = at.parentElement) {
    left += parseFloat(at.style.left) || 0;
    top += parseFloat(at.style.top) || 0;
    if (at.style.position === 'fixed' || at.classList.contains('fixed')) return { left: left + primary.x, top: top + primary.y };
  }
  return { left, top };
}

function show(host: React.ReactNode) {
  render(
    <WindowActionsContext.Provider value={{ open: vi.fn() } as unknown as WindowActions}>
      <MonitorsContext.Provider value={layout}>{host}</MonitorsContext.Provider>
    </WindowActionsContext.Provider>,
  );
}

const off = () => () => {};
let saved: typeof window.dinos;

beforeEach(() => {
  setScreenRect(layout.screen);
  saved = window.dinos;
});
afterEach(() => {
  window.dinos = saved;
});

describe('prompts over a page, with a monitor above the primary one', () => {
  it('shows a passkey request at the top of its page', async () => {
    const request = {
      requestId: 1, wcId: 5, kind: 'create', site: 'example.com', rpName: 'Example', username: 'me',
      vault: 'open', accounts: [], excluded: false, replaces: false,
    };
    window.dinos = { passkeys: { pending: async () => [request], onRequest: off, onGone: off, answer: async () => {} } } as unknown as typeof window.dinos;
    show(<PasskeyPrompt />);
    const prompt = await screen.findByRole('dialog', { name: 'Save a passkey for example.com?' });
    expect(placeOf(prompt)).toEqual({ left: PAGE.left + (PAGE.width - 380) / 2, top: PAGE.top + 8 });
    expect(prompt).toHaveClass('pointer-events-auto');
  });

  it("shows Passwords' suggestions below their field, and its offer to save at the top of the page", async () => {
    let suggest: (s: unknown) => void = () => {};
    let offer: (o: unknown) => void = () => {};
    window.dinos = {
      passwords: new Proxy({}, {
        get: (_t, name) => {
          if (name === 'onSuggest') return (cb: typeof suggest) => { suggest = cb; return () => {}; };
          if (name === 'onOffer') return (cb: typeof offer) => { offer = cb; return () => {}; };
          if (typeof name === 'string' && name.startsWith('on')) return off;
          return async () => {};
        },
      }),
    } as unknown as typeof window.dinos;
    show(<PasswordAutofillHost />);
    act(() => {
      suggest({
        requestId: 1, wcId: 5, site: 'example.com', kind: 'username', mainFrame: true,
        rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.05 }, items: [{ id: 'x', title: 'Example', username: 'me' }], cards: [], codes: [], locked: false, generated: null,
      });
      offer({ offerId: 1, wcId: 5, site: 'example.com', username: 'me', update: false });
    });
    const list = placeOf(screen.getByRole('listbox'));
    expect(list.left).toBeCloseTo(PAGE.left + 100);
    expect(list.top).toBeCloseTo(PAGE.top + 90 + 4);
    expect(placeOf(screen.getByRole('dialog', { name: 'Save your password for example.com' })).top).toBe(PAGE.top + 8);
  });
});

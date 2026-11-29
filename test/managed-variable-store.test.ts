import { afterEach, describe, expect, it, mock, spyOn, vi } from 'bun:test';

import { ManagedVariableStore } from '../src/runtime/managed-variable-store.js';

describe('ManagedVariableStore', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function mockFetch(handler: (url: string, init?: RequestInit) => unknown) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = handler(url, init);
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
  }

  it('uses global/get, scoped/list, delete-by-key, and all/delete', async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    mockFetch((url, init) => {
      calls.push({
        url,
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.includes('/global/get')) {
        return { key: 'welcome', value: 'hi' };
      }
      if (url.includes('/scoped/list')) {
        return [{ key: 'coins', value: 42 }];
      }
      if (url.includes('/scoped/delete-by-key') || url.includes('/all/delete')) {
        return { ok: true, deleted: 3 };
      }
      return {};
    });

    const store = new ManagedVariableStore({
      baseUrl: 'https://mgr.example/internal/runners/owner-1',
      token: 'tok',
    });

    expect(await store.getGlobalVariable('bot-1', 'welcome')).toBe('hi');
    expect(await store.getScopedVariables('bot-1', 'user', 'u1')).toEqual({ coins: 42 });
    await store.removeAllScopedValuesForKey('bot-1', 'user', 'coins');
    await store.deleteAllForBot('bot-1');

    expect(calls[0].url).toContain('/global/get?key=welcome');
    expect(calls[1].url).toContain('/scoped/list?');
    expect(calls[1].url).toContain('scope=user');
    expect(calls[2]).toMatchObject({
      method: 'POST',
      body: { scope: 'user', key: 'coins' },
    });
    expect(calls[2].url).toContain('/scoped/delete-by-key');
    expect(calls[3].url).toContain('/all/delete');
  });
});

describe('ManagedVariableStore: refus définitifs', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    ManagedVariableStore.onBotRevoked = null;
  });

  it('un 413 n’est pas rejoué', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('{"error":"bot_variable_limit_exceeded"}', { status: 413 });
    }) as unknown as typeof fetch;
    const store = new ManagedVariableStore({
      baseUrl: 'http://m',
      token: 't',
      resilience: { writeCoalesceMs: 0 },
    });
    for (let i = 0; i < 3; i++) {
      await expect(store.setGlobalVariable('b', 'big', 'x')).rejects.toThrow('too large');
    }
    expect(calls).toBe(1);
    store.dispose();
  });

  it('bot_not_synced répété déclenche onBotRevoked', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('{"error":"bot_not_synced"}', { status: 404 });
    }) as unknown as typeof fetch;
    const revoked: string[] = [];
    ManagedVariableStore.onBotRevoked = (id) => revoked.push(id);
    const store = new ManagedVariableStore({ baseUrl: 'http://m', token: 't' });
    for (let i = 0; i < 6; i++) await store.getGlobalVariables('b').catch(() => undefined);
    expect(revoked).toEqual(['b']);
    expect(calls).toBe(3);
    store.dispose();
  });
});

import { describe, expect, test } from 'bun:test';

import { setRuntimePresence } from '../src/discord/presence.js';
import { createBcDiscord } from '../src/scripts/script-bc-discord.js';

describe('bc.discord', () => {
  test('searchMessages reads the first message of each group like $searchMessages', async () => {
    const calls: Array<{ route: string; query: string }> = [];
    const client = {
      rest: {
        get: async (route: string, o: { query: URLSearchParams }) => {
          calls.push({ route, query: o.query.toString() });
          return {
            total_results: 7,
            messages: [[{ id: '1000', channel_id: '30', content: 'invoice', author: { id: '20' } }], []],
          };
        },
        put: async () => undefined,
      },
    };
    const d = createBcDiscord(() => client);
    const out = await d.searchMessages('10', 'invoice', { limit: 99, channelId: '30' });
    expect(out.total).toBe(7);
    expect(out.messages).toEqual([{ id: '1000', channelId: '30', authorId: '20', content: 'invoice', url: 'https://discord.com/channels/10/30/1000' }]);
    expect(calls[0].route).toBe('/guilds/10/messages/search');
    expect(calls[0].query).toContain('limit=25');
    expect(calls[0].query).toContain('channel_id=30');
    await expect(d.searchMessages('10', '')).rejects.toThrow('The search text is empty.');
    await expect(d.searchMessages('x', 'a')).rejects.toThrow('Invalid guild ID.');
  });
  test('setVoiceStatus sends null to clear', async () => {
    const puts: Array<{ route: string; body: unknown }> = [];
    const client = { rest: { get: async () => ({}), put: async (route: string, o: { body: unknown }) => void puts.push({ route, body: o.body }) } };
    const d = createBcDiscord(() => client);
    await d.setVoiceStatus('30', 'Quiz night');
    await d.setVoiceStatus('30');
    expect(puts).toEqual([
      { route: '/channels/30/voice-status', body: { status: 'Quiz night' } },
      { route: '/channels/30/voice-status', body: { status: null } },
    ]);
    await expect(d.setVoiceStatus('30', 'x'.repeat(501))).rejects.toThrow('500 characters');
  });
});

describe('setRuntimePresence', () => {
  const make = () => {
    const sent: unknown[] = [];
    return { sent, client: { user: { setPresence: (p: unknown) => void sent.push(p) } } as never };
  };
  test('validates and applies a custom status', () => {
    const { sent, client } = make();
    setRuntimePresence(client, { status: 'dnd', text: 'Back soon' }, 1000);
    expect(sent).toEqual([{ status: 'dnd', activities: [{ name: 'Custom Status', type: 4, state: 'Back soon' }] }]);
    expect(() => setRuntimePresence(client, { status: 'dnd', text: 'again' }, 5000)).toThrow('15 seconds');
    setRuntimePresence(client, { status: 'online', type: 'watching', text: 'you' }, 20_000);
    expect(sent).toHaveLength(2);
  });
  test('rejects bad values', () => {
    const { client } = make();
    expect(() => setRuntimePresence(client, { status: 'away' })).toThrow('online, idle, dnd or invisible');
    expect(() => setRuntimePresence(client, { status: 'idle', type: 'dancing' })).toThrow('activity type');
    expect(() => setRuntimePresence(client, { status: 'idle', text: 'x'.repeat(129) })).toThrow('128');
  });
});

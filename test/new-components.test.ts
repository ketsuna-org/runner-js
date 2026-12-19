import { expect, it } from 'bun:test';
import { Client } from 'discord.js';
import { colorToHex, enrichModalColorFields, mountOverflowBridge, rewriteOverflowPacket } from '../src/discord/new-components.js';

const base = {
	id: '1000000000000000001',
	application_id: '1000000000000000002',
	token: 'test-token',
	version: 1,
	user: { id: '1000000000000000003', username: 'u', discriminator: '0', avatar: null },
	channel_id: '1000000000000000004',
	app_permissions: '0',
	locale: 'en-US',
	entitlements: [],
	authorizing_integration_owners: {},
};

const overflowPayload = () => ({
	...base,
	type: 3,
	data: { component_type: 26, custom_id: 'ov_un', id: 5 },
	message: {
		id: '1000000000000000005', channel_id: base.channel_id, author: base.user, content: '', timestamp: '2026-01-01T00:00:00.000Z',
		edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [],
		embeds: [], pinned: false, type: 0, flags: 0, components: [],
	},
});

const colorModalPayload = () => ({
	...base,
	type: 5,
	data: {
		components: [{ type: 18, id: 1, component: { type: 28, id: 2, custom_id: 'color', value: 7546995 } }],
		custom_id: 'smoke_submit',
	},
});

// Mirrors discord.js WebSocketManager: it emits `raw`, then handles the same packet object.
const dispatch = (client: Client, packet: { t: string; d: unknown }): void => {
	client.emit('raw', packet);
	(client as unknown as { actions: { InteractionCreate: { handle(d: unknown): void } } }).actions.InteractionCreate.handle(packet.d);
};

it('dispatches an overflow item click once, as a button interaction', () => {
	const client = new Client({ intents: [] });
	const seen: Array<{ button: boolean; customId: string }> = [];
	client.on('interactionCreate', (i) => {
		if (i.isMessageComponent()) seen.push({ button: i.isButton(), customId: i.customId });
	});
	const dispose = mountOverflowBridge(client, (m) => { throw new Error(m); });
	dispatch(client, { t: 'INTERACTION_CREATE', d: overflowPayload() });
	expect(seen).toEqual([{ button: true, customId: 'ov_un' }]);
	dispose();
	expect(client.listenerCount('raw')).toBe(0);
});

it('falls back to values[0] and ignores packets without any id', () => {
	const withValues = { t: 'INTERACTION_CREATE', d: { type: 3, data: { component_type: 26, values: ['pick'] } } };
	expect(rewriteOverflowPacket(withValues)).toBe(true);
	expect(withValues.d.data).toMatchObject({ component_type: 2, custom_id: 'pick' });
	expect(rewriteOverflowPacket({ t: 'INTERACTION_CREATE', d: { type: 3, data: { component_type: 26 } } })).toBe(false);
	expect(rewriteOverflowPacket({ t: 'INTERACTION_CREATE', d: { type: 3, data: { component_type: 2, custom_id: 'x' } } })).toBe(false);
});

it('does not throw into the gateway on a malformed packet', () => {
	const client = new Client({ intents: [] });
	const errors: string[] = [];
	mountOverflowBridge(client, (m) => errors.push(m));
	expect(() => client.emit('raw', undefined)).not.toThrow();
	expect(() => client.emit('raw', { t: 'INTERACTION_CREATE', d: null })).not.toThrow();
	expect(errors).toHaveLength(1);
});

it('exposes the Color Picker integer and a hex string in a modal submit', () => {
	const client = new Client({ intents: [] });
	let received: unknown;
	client.on('interactionCreate', (i) => { received = i; });
	(client as unknown as { actions: { InteractionCreate: { handle(d: unknown): void } } }).actions.InteractionCreate.handle(colorModalPayload());
	const interaction = received as Parameters<typeof enrichModalColorFields>[0];
	enrichModalColorFields(interaction);
	const field = (received as { fields: { getField(id: string): { value: number; hex?: string } } }).fields.getField('color');
	expect(field.value).toBe(7546995);
	expect(field.hex).toBe('#732873');
});

it('leaves fields that are not Color Pickers without hex', () => {
	const field: { type: number; value: number; hex?: string } = { type: 4, value: 5 };
	enrichModalColorFields({ fields: { fields: new Map([['a', field]]) } } as unknown as Parameters<typeof enrichModalColorFields>[0]);
	expect(field.hex).toBeUndefined();
});

it('converts color integers to hex and rejects invalid values', () => {
	expect(colorToHex(0)).toBe('#000000');
	expect(colorToHex(0xffffff)).toBe('#ffffff');
	expect(colorToHex(-1)).toBeUndefined();
	expect(colorToHex(null)).toBeUndefined();
	expect(colorToHex('red')).toBeUndefined();
	expect(() => enrichModalColorFields(undefined)).not.toThrow();
});

import type { Client, Interaction } from 'discord.js';

/** Overflow menu (select-like popup of items), unknown to discord.js 14.27: its item click is dropped. */
const OVERFLOW_COMPONENT_TYPE = 26;
const BUTTON_COMPONENT_TYPE = 2;
const COLOR_PICKER_COMPONENT_TYPE = 28;
const MESSAGE_COMPONENT_INTERACTION = 3;

interface RawInteractionPacket {
	t?: string;
	d?: {
		type?: number;
		data?: { component_type?: number; custom_id?: unknown; values?: unknown };
	};
}

/**
 * Route an overflow item click through the button path. The item id is `custom_id`; the first of
 * `values` is tolerated when `custom_id` is absent. Returns whether the packet was rewritten.
 */
export function rewriteOverflowPacket(packet: RawInteractionPacket): boolean {
	const data = packet.d?.data;
	if (packet.t !== 'INTERACTION_CREATE' || packet.d?.type !== MESSAGE_COMPONENT_INTERACTION) return false;
	if (!data || data.component_type !== OVERFLOW_COMPONENT_TYPE) return false;
	const values = Array.isArray(data.values) ? data.values : [];
	const customId = typeof data.custom_id === 'string' && data.custom_id !== ''
		? data.custom_id
		: typeof values[0] === 'string' ? values[0] : undefined;
	if (customId === undefined) return false;
	packet.d = { ...packet.d, data: { ...data, component_type: BUTTON_COMPONENT_TYPE, custom_id: customId } };
	return true;
}

/**
 * discord.js ignores type 26 interactions. Replay them as button interactions so every handler (filters,
 * `customId`, `isButton()`) sees them like a button click. Never throws into the gateway.
 */
export function mountOverflowBridge(client: Client, onError: (message: string) => void): () => void {
	const onRaw = (packet: RawInteractionPacket): void => {
		try {
			if (!rewriteOverflowPacket(packet)) return;
			(client as unknown as { actions: { InteractionCreate: { handle(data: unknown): void } } })
				.actions.InteractionCreate.handle(packet.d);
		} catch (error) {
			onError(`Overflow interaction ignored: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	client.on('raw', onRaw);
	return () => { client.off('raw', onRaw); };
}

/** `#rrggbb` for an RGB integer, or undefined when the value is not a valid color. */
export function colorToHex(value: unknown): string | undefined {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffff) return undefined;
	return `#${value.toString(16).padStart(6, '0')}`;
}

/** Add `hex` next to the integer `value` of each Color Picker field of a modal submit. */
export function enrichModalColorFields(interaction: Interaction | undefined): void {
	try {
		const fields = (interaction as { fields?: { fields?: Map<string, { type?: number; value?: unknown; hex?: string }> } } | undefined)
			?.fields?.fields;
		if (!fields || typeof fields.values !== 'function') return;
		for (const field of fields.values()) {
			if (field.type !== COLOR_PICKER_COMPONENT_TYPE) continue;
			const hex = colorToHex(field.value);
			if (hex !== undefined) field.hex = hex;
		}
	} catch {
		// Enrichment is best effort: the integer value stays available.
	}
}

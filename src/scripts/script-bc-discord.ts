// bc.presence et bc.discord : ce que discord.js 14.27 ne propose pas (recherche de messages, statut vocal) ou ce
// qui touche à l'état du bot (statut en cours d'exécution). Parité avec `$setBotStatus`, `$searchMessages` et
// `$setVoiceStatus` côté BibiScript.
import { setRuntimePresence, type RuntimePresence } from '../discord/presence.js';

export interface BcPresence {
  /** `$setBotStatus` : change le statut du bot tant qu'il tourne (une fois toutes les 15 s au plus). */
  set(presence: RuntimePresence): void;
}

export interface BcSearchedMessage {
  id: string;
  channelId: string;
  authorId: string;
  content: string;
  url: string;
}

export interface BcSearchMessagesOptions {
  limit?: number;
  channelId?: string;
  authorId?: string;
}

export interface BcSearchResult {
  total: number;
  messages: BcSearchedMessage[];
}

export interface BcDiscord {
  /** `$searchMessages` : cherche un texte dans les messages d'un serveur (25 résultats au plus). */
  searchMessages(guildId: string, query: string, options?: BcSearchMessagesOptions): Promise<BcSearchResult>;
  /** `$setVoiceStatus` : statut affiché sous le nom d'un salon vocal ; vide pour l'effacer (500 caractères au plus). */
  setVoiceStatus(channelId: string, status?: string): Promise<void>;
}

interface RestClientLike {
  rest: {
    get(route: string, options?: { query?: URLSearchParams }): Promise<unknown>;
    put(route: string, options?: { body?: unknown }): Promise<unknown>;
  };
  user?: unknown;
}

function snowflake(raw: unknown, label: string): string {
  const value = String(raw ?? '').trim();
  if (!/^[0-9]{1,25}$/.test(value)) throw new Error(`Invalid ${label} ID.`);
  return value;
}

export function createBcPresence(getClient: () => unknown): BcPresence {
  return {
    set(presence) {
      setRuntimePresence(getClient() as never, presence);
    },
  };
}

export function createBcDiscord(getClient: () => unknown): BcDiscord {
  const client = () => {
    const c = getClient() as RestClientLike | undefined;
    if (!c?.rest) throw new Error('The bot is not connected.');
    return c;
  };
  return {
    async searchMessages(guildId, query, options = {}) {
      const guild = snowflake(guildId, 'guild');
      const content = String(query ?? '');
      if (content === '') throw new Error('The search text is empty.');
      const limit = Math.min(25, Math.max(1, Math.trunc(options.limit ?? 10) || 10));
      const params = new URLSearchParams({ content, limit: String(limit) });
      if (options.channelId) params.set('channel_id', snowflake(options.channelId, 'channel'));
      if (options.authorId) params.set('author_id', snowflake(options.authorId, 'user'));
      const raw = (await client().rest.get(`/guilds/${guild}/messages/search`, { query: params })) as {
        total_results?: number;
        messages?: Array<Array<Record<string, unknown>>>;
      };
      const messages: BcSearchedMessage[] = [];
      for (const group of raw?.messages ?? []) {
        const hit = group?.[0];
        if (!hit) continue;
        const channelId = String(hit.channel_id ?? '');
        const id = String(hit.id ?? '');
        messages.push({
          id,
          channelId,
          authorId: String((hit.author as { id?: unknown } | undefined)?.id ?? ''),
          content: String(hit.content ?? ''),
          url: `https://discord.com/channels/${guild}/${channelId}/${id}`,
        });
      }
      return { total: Number(raw?.total_results ?? messages.length), messages };
    },
    async setVoiceStatus(channelId, status = '') {
      const channel = snowflake(channelId, 'channel');
      const text = String(status ?? '');
      if (text.length > 500) throw new Error('A voice status holds 500 characters at most.');
      await client().rest.put(`/channels/${channel}/voice-status`, { body: { status: text === '' ? null : text } });
    },
  };
}

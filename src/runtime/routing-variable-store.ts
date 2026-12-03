import { PostgresVariableStore } from './postgres-variable-store.js';
import type { ScopedIndexQueryOptions, VariableDatabase } from './variable-database.js';

/**
 * Choisit, bot par bot, où vivent les variables : la base PostgreSQL partagée d'un bot réparti sur
 * plusieurs runners (`sharedDatabaseUrl`), sinon le stockage habituel du runner.
 */
export class RoutingVariableStore implements VariableDatabase {
  private readonly shared = new Map<string, { url: string; store: PostgresVariableStore }>();

  constructor(private readonly base: VariableDatabase) {}

  /** Appelé au démarrage ou au rechargement d'un bot : `url` vide = stockage habituel. */
  async setBotSharedDatabase(botId: string, url: string | undefined | null): Promise<void> {
    const wanted = (url ?? '').trim();
    const current = this.shared.get(botId);
    if (current && current.url === wanted) return;
    if (current) {
      this.shared.delete(botId);
      await current.store.dispose().catch(() => {});
    }
    if (wanted) {
      this.shared.set(botId, { url: wanted, store: new PostgresVariableStore(wanted) });
    }
  }

  /** Copie les variables du stockage habituel de ce runner vers la base partagée `url`. Rend le nombre copié. */
  async copyBaseToShared(botId: string, url: string): Promise<number> {
    const target = new PostgresVariableStore(url);
    let count = 0;
    try {
      const globals = await this.base.getGlobalVariables(botId);
      for (const [key, value] of Object.entries(globals)) {
        await target.setGlobalVariable(botId, key, value);
        count++;
      }
      for (const scope of ['guild', 'user', 'channel', 'guildMember', 'message', 'role']) {
        for (const contextId of await this.base.listContextIds(botId, scope, '')) {
          const values = (await this.base.getScopedVariables?.(botId, scope, contextId)) ?? {};
          for (const [key, value] of Object.entries(values)) {
            await target.setScopedVariable(botId, scope, contextId, key, value);
            count++;
          }
        }
      }
    } finally {
      await target.dispose().catch(() => {});
    }
    return count;
  }

  private target(botId: string): VariableDatabase {
    return this.shared.get(botId)?.store ?? this.base;
  }

  getGlobalVariables(botId: string) {
    return this.target(botId).getGlobalVariables(botId);
  }
  async getGlobalVariable(botId: string, key: string) {
    const target = this.target(botId);
    return target.getGlobalVariable
      ? target.getGlobalVariable(botId, key)
      : (await target.getGlobalVariables(botId))[key];
  }
  setGlobalVariable(botId: string, key: string, value: unknown) {
    return this.target(botId).setGlobalVariable(botId, key, value);
  }
  removeGlobalVariable(botId: string, key: string) {
    return this.target(botId).removeGlobalVariable(botId, key);
  }
  renameGlobalVariable(botId: string, oldKey: string, newKey: string) {
    return this.target(botId).renameGlobalVariable(botId, oldKey, newKey);
  }
  async getScopedVariables(botId: string, scope: string, contextId: string) {
    const target = this.target(botId);
    return target.getScopedVariables ? target.getScopedVariables(botId, scope, contextId) : {};
  }
  getScopedVariable(botId: string, scope: string, contextId: string, key: string) {
    return this.target(botId).getScopedVariable(botId, scope, contextId, key);
  }
  setScopedVariable(botId: string, scope: string, contextId: string, key: string, value: unknown) {
    return this.target(botId).setScopedVariable(botId, scope, contextId, key, value);
  }
  removeScopedVariable(botId: string, scope: string, contextId: string, key: string) {
    return this.target(botId).removeScopedVariable(botId, scope, contextId, key);
  }
  listContextIds(botId: string, scope: string, searchKey: string) {
    return this.target(botId).listContextIds(botId, scope, searchKey);
  }
  removeAllScopedValuesForKey(botId: string, scope: string, key: string) {
    return this.target(botId).removeAllScopedValuesForKey(botId, scope, key);
  }
  async deleteAllForBot(botId: string) {
    await this.target(botId).deleteAllForBot?.(botId);
  }
  async queryScopedVariableIndex(
    botId: string,
    scope: string,
    key: string,
    options?: ScopedIndexQueryOptions,
  ) {
    const target = this.target(botId);
    if (!target.queryScopedVariableIndex) {
      return { items: [], count: 0, total: 0 };
    }
    return target.queryScopedVariableIndex(botId, scope, key, options);
  }
  async warmUp(botId: string) {
    const shared = this.shared.get(botId);
    if (shared) return;
    await this.base.warmUp?.(botId);
  }
  async dispose() {
    await Promise.all([...this.shared.values()].map((entry) => entry.store.dispose().catch(() => {})));
    this.shared.clear();
    await this.base.dispose?.();
  }
}

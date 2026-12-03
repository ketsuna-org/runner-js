import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { PostgresVariableStore } from '../src/runtime/postgres-variable-store.js';
import { RoutingVariableStore } from '../src/runtime/routing-variable-store.js';
import { JsonVariableStore } from '../src/runtime/json-variable-store.js';

// Nécessite une base PostgreSQL : BC_TEST_POSTGRES_URL=postgresql://user@127.0.0.1:5432/db
const url = process.env.BC_TEST_POSTGRES_URL;
const maybe = url ? describe : describe.skip;

maybe('PostgresVariableStore', () => {
  const bot = `bot-${Date.now()}`;
  let store: PostgresVariableStore;

  beforeEach(() => {
    store = new PostgresVariableStore(url!);
  });
  afterEach(async () => {
    await store.deleteAllForBot(bot);
    await store.dispose();
  });

  it('variables globales et par membre, partagées entre deux connexions', async () => {
    await store.setGlobalVariable(bot, 'a', 'texte');
    await store.setGlobalVariable(bot, 'n', 42);
    expect(await store.getGlobalVariable(bot, 'a')).toBe('texte');
    expect(await store.getGlobalVariable(bot, 'n')).toBe(42);
    await store.setGlobalVariable(bot, 'a', 'remplacé');
    expect(Object.keys(await store.getGlobalVariables(bot)).length).toBe(2);

    const other = new PostgresVariableStore(url!);
    await store.setScopedVariable(bot, 'guildMember', '1:2', 'xp', 10);
    expect(await other.getScopedVariable(bot, 'guildMember', '1:2', 'xp')).toBe(10);
    expect(await store.listContextIds(bot, 'guildMember', '')).toEqual(['1:2']);
    await store.setScopedVariable(bot, 'user', 'u1', 'score', 5);
    await store.setScopedVariable(bot, 'user', 'u2', 'score', 9);
    const top = await store.queryScopedVariableIndex(bot, 'user', 'score');
    expect(top.items[0]!.contextId).toBe('u2');
    await other.dispose();
  });

  it('le routeur envoie un bot réparti vers la base partagée et les autres vers le stockage habituel', async () => {
    const router = new RoutingVariableStore(new JsonVariableStore(`/tmp/bc-json-${Date.now()}`));
    await router.setBotSharedDatabase(bot, url);
    await router.setGlobalVariable(bot, 'k', 'partagé');
    expect(await store.getGlobalVariable(bot, 'k')).toBe('partagé');
    await router.setBotSharedDatabase(bot, '');
    expect(await router.getGlobalVariable(bot, 'k')).toBeUndefined();
    await router.dispose();
  });
});

import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LocalDocumentsGateway } from '../src/documents/local-documents.js';

const url = process.env.BC_TEST_POSTGRES_URL;
const maybe = url ? describe : describe.skip;

maybe('$db* partagé entre deux runners', () => {
  test('écritures visibles de l’un à l’autre, aucune incrémentation perdue', async () => {
    const botId = `bot-shared-${Date.now()}`;
    const a = new LocalDocumentsGateway({ dir: mkdtempSync(join(tmpdir(), 'dba-')) });
    const b = new LocalDocumentsGateway({ dir: mkdtempSync(join(tmpdir(), 'dbb-')) });
    await a.setBotSharedDatabase(botId, url);
    await b.setBotSharedDatabase(botId, url);
    const bot = { kind: 'bot', id: '' } as const;
    await a.apply(botId, bot, [{ op: 'set', collection: 'xp', id: 'u1', value: { n: 1 } }]);
    expect((await b.get(botId, bot, 'xp', 'u1'))?.data).toEqual({ n: 1 });
    const incr = (g: LocalDocumentsGateway) => g.apply(botId, bot, [{ op: 'incr', collection: 'xp', id: 'u1', path: 'n', delta: 1 }]);
    await Promise.all([...Array(10)].flatMap(() => [incr(a), incr(b)]));
    expect((await a.get(botId, bot, 'xp', 'u1'))?.data).toEqual({ n: 21 });
    expect((await b.get(botId, bot, 'xp', 'u1'))?.data).toEqual({ n: 21 });
    a.close();
    b.close();
  });
});

maybe('copie locale → base partagée', () => {
  test('variables et documents arrivent dans PostgreSQL', async () => {
    const botId = `bot-copy-${Date.now()}`;
    const dir = mkdtempSync(join(tmpdir(), 'dbc-'));
    const local = new LocalDocumentsGateway({ dir });
    const bot = { kind: 'bot', id: '' } as const;
    await local.apply(botId, bot, [{ op: 'set', collection: 'xp', id: 'u1', value: { n: 5 } }]);
    expect(await local.copyToSharedDatabase(botId, url!)).toBe(1);
    const shared = new LocalDocumentsGateway({ dir: mkdtempSync(join(tmpdir(), 'dbd-')) });
    await shared.setBotSharedDatabase(botId, url);
    expect((await shared.get(botId, bot, 'xp', 'u1'))?.data).toEqual({ n: 5 });
    local.close();
    shared.close();
  });
});

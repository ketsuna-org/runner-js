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

import pg from 'pg';

import {
  composeGuildMemberContextId,
  parseScopedContextParts,
} from './scoped-context-parts.js';
import type {
  ScopedIndexQueryOptions,
  ScopedIndexQueryResult,
  VariableDatabase,
} from './variable-database.js';
import {
  compareVariableValues,
  deserializeVariableValue,
  serializeVariableValue,
} from './variable-serialization.js';

interface Row {
  context_id_1: string;
  context_id_2: string;
  key: string;
  value_raw: string;
  value_type: string;
  expires_at: string | number | null;
}

function isExpired(expiresAt: string | number | null | undefined, now: number): boolean {
  return expiresAt != null && Number(expiresAt) < now;
}

/**
 * Variables d'un bot dans une base PostgreSQL PARTAGÉE (fournie par l'utilisateur), pour un bot réparti
 * sur plusieurs runners. Même table (`bc_variables`) et même comportement que la version Dart du runner :
 * un runner Dart et un runner JS pourraient lire les mêmes lignes.
 */
export class PostgresVariableStore implements VariableDatabase {
  private pool: pg.Pool | null = null;
  private ready: Promise<void> | null = null;

  constructor(private readonly connectionString: string) {}

  /** Teste la connexion et rend la version du serveur, sans rien créer. */
  static async probe(connectionString: string): Promise<string> {
    const client = new pg.Client({ connectionString });
    await client.connect();
    try {
      const result = await client.query('SHOW server_version');
      return String(result.rows[0]?.server_version ?? '');
    } finally {
      await client.end();
    }
  }

  private init(): Promise<void> {
    if (!this.ready) {
      this.ready = this.doInit().catch((error) => {
        this.ready = null;
        throw error;
      });
    }
    return this.ready;
  }

  private async doInit(): Promise<void> {
    this.pool = new pg.Pool({ connectionString: this.connectionString, max: 4 });
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS bc_variables (
        id BIGSERIAL PRIMARY KEY,
        bot_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        context_id_1 TEXT NOT NULL,
        context_id_2 TEXT NOT NULL DEFAULT '',
        key TEXT NOT NULL,
        value_raw TEXT NOT NULL,
        value_type TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        expires_at BIGINT,
        UNIQUE(bot_id, scope, context_id_1, context_id_2, key),
        CHECK(scope IN ('_global_', 'guild', 'user', 'channel', 'guildMember', 'message', 'role'))
      )
    `);
    await this.pool.query(
      'CREATE INDEX IF NOT EXISTS bc_variables_bot_lookup ON bc_variables(bot_id, scope, context_id_1, context_id_2)',
    );
    await this.pool.query(
      'CREATE INDEX IF NOT EXISTS bc_variables_scope_key ON bc_variables(bot_id, scope, key)',
    );
  }

  private async query<T extends pg.QueryResultRow = Row>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    await this.init();
    const result = await this.pool!.query<T>(sql, params);
    return result.rows;
  }

  private async upsert(
    botId: string,
    scope: string,
    ctx1: string,
    ctx2: string,
    key: string,
    value: unknown,
  ): Promise<void> {
    const { raw, type } = serializeVariableValue(value);
    const now = Date.now();
    await this.query(
      `INSERT INTO bc_variables (bot_id, scope, context_id_1, context_id_2, key, value_raw, value_type, created_at, updated_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, NULL)
       ON CONFLICT (bot_id, scope, context_id_1, context_id_2, key) DO UPDATE SET
         value_raw = EXCLUDED.value_raw,
         value_type = EXCLUDED.value_type,
         updated_at = EXCLUDED.updated_at,
         expires_at = EXCLUDED.expires_at`,
      [botId, scope, ctx1, ctx2, key, raw, type, now],
    );
  }

  async getGlobalVariables(botId: string): Promise<Record<string, unknown>> {
    const now = Date.now();
    const rows = await this.query(
      'SELECT key, value_raw, value_type, expires_at FROM bc_variables WHERE bot_id = $1 AND scope = $2 ORDER BY updated_at ASC, id ASC',
      [botId, '_global_'],
    );
    const output: Record<string, unknown> = {};
    for (const row of rows) {
      if (isExpired(row.expires_at, now)) continue;
      output[row.key] = deserializeVariableValue(row.value_raw, row.value_type);
    }
    return output;
  }

  async getGlobalVariable(botId: string, key: string): Promise<unknown> {
    return (await this.getGlobalVariables(botId))[key];
  }

  async setGlobalVariable(botId: string, key: string, value: unknown): Promise<void> {
    await this.upsert(botId, '_global_', '', '', key, value);
  }

  async removeGlobalVariable(botId: string, key: string): Promise<void> {
    await this.query('DELETE FROM bc_variables WHERE bot_id = $1 AND scope = $2 AND key = $3', [
      botId,
      '_global_',
      key,
    ]);
  }

  async renameGlobalVariable(botId: string, oldKey: string, newKey: string): Promise<void> {
    await this.query(
      'UPDATE bc_variables SET key = $1, updated_at = $2 WHERE bot_id = $3 AND scope = $4 AND key = $5',
      [newKey, Date.now(), botId, '_global_', oldKey],
    );
  }

  async getScopedVariable(
    botId: string,
    scope: string,
    contextId: string,
    key: string,
  ): Promise<unknown> {
    const { ctx1, ctx2 } = parseScopedContextParts(scope, contextId);
    const rows = await this.query(
      `SELECT value_raw, value_type, expires_at FROM bc_variables
       WHERE bot_id = $1 AND scope = $2 AND context_id_1 = $3 AND context_id_2 = $4 AND key = $5
       ORDER BY updated_at DESC, id DESC LIMIT 1`,
      [botId, scope, ctx1, ctx2, key],
    );
    const row = rows[0];
    if (!row) return null;
    if (isExpired(row.expires_at, Date.now())) {
      await this.removeScopedVariable(botId, scope, contextId, key);
      return null;
    }
    return deserializeVariableValue(row.value_raw, row.value_type);
  }

  async getScopedVariables(
    botId: string,
    scope: string,
    contextId: string,
  ): Promise<Record<string, unknown>> {
    const { ctx1, ctx2 } = parseScopedContextParts(scope, contextId);
    const now = Date.now();
    const rows = await this.query(
      `SELECT key, value_raw, value_type, expires_at FROM bc_variables
       WHERE bot_id = $1 AND scope = $2 AND context_id_1 = $3 AND context_id_2 = $4`,
      [botId, scope, ctx1, ctx2],
    );
    const output: Record<string, unknown> = {};
    for (const row of rows) {
      if (isExpired(row.expires_at, now)) continue;
      output[row.key] = deserializeVariableValue(row.value_raw, row.value_type);
    }
    return output;
  }

  async setScopedVariable(
    botId: string,
    scope: string,
    contextId: string,
    key: string,
    value: unknown,
  ): Promise<void> {
    const { ctx1, ctx2 } = parseScopedContextParts(scope, contextId);
    await this.upsert(botId, scope, ctx1, ctx2, key, value);
  }

  async removeScopedVariable(
    botId: string,
    scope: string,
    contextId: string,
    key: string,
  ): Promise<void> {
    const { ctx1, ctx2 } = parseScopedContextParts(scope, contextId);
    await this.query(
      'DELETE FROM bc_variables WHERE bot_id = $1 AND scope = $2 AND context_id_1 = $3 AND context_id_2 = $4 AND key = $5',
      [botId, scope, ctx1, ctx2, key],
    );
  }

  async listContextIds(botId: string, scope: string, searchKey: string): Promise<string[]> {
    const trimmed = searchKey.trim();
    const params: unknown[] = [botId, scope];
    let keyClause = '';
    if (trimmed.length > 0) {
      params.push(trimmed);
      keyClause = ' AND key = $3';
    }
    if (scope === 'guildMember') {
      const rows = await this.query(
        `SELECT DISTINCT context_id_1, context_id_2 FROM bc_variables WHERE bot_id = $1 AND scope = $2${keyClause}`,
        params,
      );
      return rows
        .map((row) => composeGuildMemberContextId(row.context_id_1, row.context_id_2 ?? ''))
        .filter((id) => id.length > 0);
    }
    const rows = await this.query(
      `SELECT DISTINCT context_id_1 FROM bc_variables WHERE bot_id = $1 AND scope = $2${keyClause} AND context_id_1 <> ''`,
      params,
    );
    return rows.map((row) => row.context_id_1).filter((id) => id.length > 0);
  }

  async removeAllScopedValuesForKey(botId: string, scope: string, key: string): Promise<void> {
    await this.query('DELETE FROM bc_variables WHERE bot_id = $1 AND scope = $2 AND key = $3', [
      botId,
      scope,
      key,
    ]);
  }

  async deleteAllForBot(botId: string): Promise<void> {
    await this.query('DELETE FROM bc_variables WHERE bot_id = $1', [botId]);
  }

  async queryScopedVariableIndex(
    botId: string,
    scope: string,
    key: string,
    options: ScopedIndexQueryOptions = {},
  ): Promise<ScopedIndexQueryResult> {
    const safeOffset = options.offset != null && options.offset > 0 ? options.offset : 0;
    const safeLimit = Math.min(Math.max(options.limit ?? 25, 1), 1000);
    const descending = options.descending !== false;
    const now = Date.now();
    const rows = await this.query(
      'SELECT context_id_1, context_id_2, key, value_raw, value_type, expires_at FROM bc_variables WHERE bot_id = $1 AND scope = $2 AND key = $3',
      [botId, scope, key],
    );
    const items = rows
      .filter((row) => !isExpired(row.expires_at, now))
      .map((row) => ({
        contextId:
          scope === 'guildMember'
            ? composeGuildMemberContextId(row.context_id_1, row.context_id_2 ?? '')
            : row.context_id_1,
        key: row.key,
        value: deserializeVariableValue(row.value_raw, row.value_type),
      }))
      .filter((entry) => entry.contextId.length > 0)
      .sort((left, right) => compareVariableValues(left.value, right.value, descending));
    const total = items.length;
    const paged = safeOffset >= total ? [] : items.slice(safeOffset, Math.min(safeOffset + safeLimit, total));
    return { items: paged, count: paged.length, total };
  }

  async dispose(): Promise<void> {
    const pool = this.pool;
    this.pool = null;
    this.ready = null;
    await pool?.end();
  }
}

import path from 'node:path';

import { BunSqliteVariableStore } from './bun-sqlite-variable-store.js';
import { JsonVariableStore } from './json-variable-store.js';
import { ManagedVariableStore } from './managed-variable-store.js';
import type { VariableDatabase } from './variable-database.js';

export interface VariableStoreEnv {
  managedRunnerApi: string;
  managedRunnerToken: string;
}

export function resolveVariablesDir(dataDir: string): string {
  return path.join(dataDir, 'variables');
}

export async function resolveVariableStore(
  dataDir: string,
  env: VariableStoreEnv,
): Promise<VariableDatabase> {
  const managedApi = env.managedRunnerApi.trim();
  const managedToken = env.managedRunnerToken.trim();
  if (managedApi && managedToken) {
    console.info('[VariableStore] Using managed store (Manager API)');
    // Un runner JS porte un seul bot : si le Manager ne le lui reconnaît plus, on sort (le pod se réenregistre).
    ManagedVariableStore.onBotRevoked = (botId) => {
      console.warn(`[VariableStore] Bot ${botId} revoked by the Manager, exiting.`);
      setTimeout(() => process.exit(0), 500);
    };
    return new ManagedVariableStore({ baseUrl: managedApi, token: managedToken });
  }

  const variablesDir = resolveVariablesDir(dataDir);
  try {
    const sqlite = new BunSqliteVariableStore(variablesDir);
    await sqlite.init();
    console.info(`[VariableStore] Using local SQLite store at ${sqlite.dbPath}`);
    return sqlite;
  } catch (error) {
    console.warn('[VariableStore] SQLite init failed, falling back to JSON:', error);
    console.info(`[VariableStore] Using JSON fallback at ${variablesDir}`);
    return new JsonVariableStore(variablesDir);
  }
}

import os from 'node:os';
import { describe, expect, it } from 'bun:test';

import { readProcessCpuPercent } from '../src/http/server.js';

describe('readProcessCpuPercent', () => {
  it('renvoie null à la première lecture puis un pourcentage de ce processus', async () => {
    expect(readProcessCpuPercent('t')).toBeNull();
    const end = Date.now() + 400;
    while (Date.now() < end) {
      // boucle active : le processus consomme du CPU
    }
    const pct = readProcessCpuPercent('t');
    expect(pct).not.toBeNull();
    // Un cœur plein = 100 / nombre de cœurs (% de la machine).
    expect(pct!).toBeGreaterThan(20 / os.cpus().length);
    expect(pct!).toBeLessThanOrEqual(100);
  });

  it('garde une fenêtre par clé', () => {
    expect(readProcessCpuPercent('a')).toBeNull();
    expect(readProcessCpuPercent('b')).toBeNull();
  });
});

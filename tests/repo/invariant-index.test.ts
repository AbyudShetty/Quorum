// Audit V15: every security invariant in the threat model has a row in the invariant test index,
// and every test file the index names exists. The index is docs/INVARIANT_TESTS.md.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path: string): string => readFileSync(join(root, path), 'utf8');

const invariants = [
  ...new Set([...read('docs/THREAT_MODEL.md').matchAll(/^\| (INV-\d+) +\|/gm)].map((m) => m[1])),
];
const index = read('docs/INVARIANT_TESTS.md');

describe('invariant test index', () => {
  it('finds the invariants in the threat model', () => {
    expect(invariants.length).toBeGreaterThanOrEqual(34);
  });

  it.each(invariants)('has a row for %s', (id) => {
    expect(index).toMatch(new RegExp(`^\\| ${String(id)} +\\|`, 'm'));
  });

  it('names only test files that exist', () => {
    const named = [...index.matchAll(/`((?:packages|tests)\/[^`]+\.ts)`/g)].map((m) => m[1] ?? '');
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((path) => !existsSync(join(root, path)))).toEqual([]);
  });
});

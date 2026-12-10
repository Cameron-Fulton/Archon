import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  checkPack,
  OWNED_PATHS,
  PACK_ROOT,
  REQUIRED_FILES,
  REQUIRED_WORKFLOWS,
} from './our-sdlc-pack';

const ROOT = join(import.meta.dir, '..');
const trackTempRoot = trackTempRoots();

describe('our SDLC pack', () => {
  test('holds every workflow the factory starts, once, unshadowed and not deprecated', () => {
    expect(checkPack(ROOT)).toEqual([]);
  });

  describe('check', () => {
    function fixture(files: Record<string, string>): string {
      const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'our-sdlc-pack-')));
      for (const path of [...OWNED_PATHS, ...REQUIRED_FILES]) {
        if (path.endsWith('.ts')) {
          // a file: its folder, then the file
          mkdirSync(dirname(join(root, path)), { recursive: true });
          writeFileSync(join(root, path), '');
        } else mkdirSync(join(root, path), { recursive: true });
      }
      REQUIRED_WORKFLOWS.forEach((name, index) => {
        writeFileSync(join(root, PACK_ROOT, `w${index}.yaml`), `name: ${name}\n`);
      });
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      }
      return root;
    }

    test('passes a complete pack', () => {
      expect(checkPack(fixture({}))).toEqual([]);
    });

    test('names a missing workflow, a duplicate, a shadow and a deprecation', () => {
      const problems = checkPack(
        fixture({
          [`${PACK_ROOT}/w0.yaml`]: 'name: something-else\n',
          [`${PACK_ROOT}/dup/a.yaml`]: 'name: archon-ship\n',
          '.archon/workflows/other/b.yaml': "name: 'archon-merge-queue'\n",
          [`${PACK_ROOT}/.pack/pack.yaml`]: 'deprecated: >-\n  gone\n',
          '.archon/packs/sdlc.yaml': 'settings:\n  ci: forge\n',
        })
      ).join('\n');
      expect(problems).toContain(".archon/packs/sdlc.yaml is upstream's and must not exist");
      expect(problems).toContain('archon-attention is missing');
      expect(problems).toContain('archon-ship is defined twice');
      expect(problems).toContain('.archon/workflows/other/b.yaml defines archon-merge-queue');
      expect(problems).toContain('marks our pack deprecated');
    });
  });
});

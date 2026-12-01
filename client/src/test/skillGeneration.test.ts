import { createRequire } from 'node:module';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { syncSkillDirectory } = require('../../../scripts/sync-skills.js');

it('generates a complete skill and removes stale output when the canonical files change', () => {
  const root = mkdtempSync(join(tmpdir(), 'skill-sync-'));
  try {
    const source = join(root, '.agents/skills/research');
    const destination = join(root, '.claude/skills/research');
    mkdirSync(join(source, 'scripts'), { recursive: true });
    writeFileSync(join(source, 'SKILL.md'), 'original instructions');
    writeFileSync(join(source, 'scripts/helper.sh'), '#!/bin/sh\n');
    chmodSync(join(source, 'scripts/helper.sh'), 0o755);
    writeFileSync(join(source, '.DS_Store'), 'local metadata');
    syncSkillDirectory(source, destination);
    expect(readFileSync(join(destination, 'SKILL.md'), 'utf8')).toBe('original instructions');
    if (process.platform !== 'win32')
      expect(statSync(join(destination, 'scripts/helper.sh')).mode & 0o777).toBe(0o755);
    expect(existsSync(join(destination, '.DS_Store'))).toBe(false);

    writeFileSync(join(source, 'SKILL.md'), 'updated instructions');
    rmSync(join(source, 'scripts'), { recursive: true });
    mkdirSync(join(source, 'references'));
    writeFileSync(join(source, 'references/schema.md'), 'new reference');
    const otherSettings = join(root, '.claude/launch.json');
    writeFileSync(otherSettings, '{}');
    syncSkillDirectory(source, destination);
    syncSkillDirectory(source, destination);
    expect(readFileSync(join(destination, 'SKILL.md'), 'utf8')).toBe('updated instructions');
    expect(readFileSync(join(destination, 'references/schema.md'), 'utf8')).toBe('new reference');
    expect(existsSync(join(destination, 'scripts'))).toBe(false);
    expect(readFileSync(otherSettings, 'utf8')).toBe('{}');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')(
  'replaces generated links without changing their targets',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'skill-sync-links-'));
    try {
      const source = join(root, 'source');
      const destination = join(root, 'generated');
      const outside = join(root, 'other-files');
      mkdirSync(source);
      mkdirSync(outside);
      writeFileSync(join(source, 'SKILL.md'), 'canonical');
      writeFileSync(join(outside, 'SKILL.md'), 'keep');
      symlinkSync(outside, destination, 'dir');
      syncSkillDirectory(source, destination);
      expect(readFileSync(join(outside, 'SKILL.md'), 'utf8')).toBe('keep');
      expect(readFileSync(join(destination, 'SKILL.md'), 'utf8')).toBe('canonical');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

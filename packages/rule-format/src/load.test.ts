import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { loadRules } from './load.ts';
import { GOOD } from './test-rule.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rules-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const put = async (path: string, text: string) => {
  await mkdir(join(dir, path, '..'), { recursive: true });
  await writeFile(join(dir, path), text);
};
const withId = (id: string) => GOOD.replace('id: failed-sign-in-spike', `id: ${id}`);

describe('loadRules', () => {
  it('reads rule files in nested folders, in path order', async () => {
    await put('web/b.rule.yaml', withId('b'));
    await put('a.rule.yml', withId('a'));
    await put('web/c.rule.yaml', withId('c'));
    const { rules, errors } = await loadRules(dir);
    expect(errors).toEqual([]);
    expect(rules.map((r) => [r.path, r.rule.id])).toEqual([
      ['a.rule.yml', 'a'],
      [join('web', 'b.rule.yaml'), 'b'],
      [join('web', 'c.rule.yaml'), 'c'],
    ]);
  });

  it('ignores other files, hidden folders and node_modules', async () => {
    await put('README.md', '# rules');
    await put('notes.yaml', 'id: x');
    await put('.github/x.rule.yaml', withId('hidden'));
    await put('node_modules/p/x.rule.yaml', withId('dep'));
    await put('ok.rule.yaml', withId('ok'));
    expect((await loadRules(dir)).rules.map((r) => r.rule.id)).toEqual(['ok']);
  });

  it('skips symbolic links to files and folders', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'outside-'));
    try {
      await writeFile(join(outside, 'evil.rule.yaml'), withId('evil'));
      await symlink(join(outside, 'evil.rule.yaml'), join(dir, 'link.rule.yaml'));
      await symlink(outside, join(dir, 'linked-dir'));
      await put('ok.rule.yaml', withId('ok'));
      expect((await loadRules(dir)).rules.map((r) => r.rule.id)).toEqual(['ok']);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('reports a bad file and still loads the rest', async () => {
    await put('bad.rule.yaml', 'id: [');
    await put('ok.rule.yaml', withId('ok'));
    const { rules, errors } = await loadRules(dir);
    expect(rules.map((r) => r.rule.id)).toEqual(['ok']);
    expect(errors).toEqual([{ path: 'bad.rule.yaml', message: expect.stringMatching(/YAML/) }]);
  });

  it('refuses both files when two share a rule ID', async () => {
    await put('one.rule.yaml', withId('same'));
    await put('two.rule.yaml', withId('same'));
    await put('ok.rule.yaml', withId('ok'));
    const { rules, errors } = await loadRules(dir);
    expect(rules.map((r) => r.rule.id)).toEqual(['ok']);
    expect(errors.map((e) => e.path)).toEqual(['one.rule.yaml', 'two.rule.yaml']);
  });

  it('refuses an oversized file without reading it as a rule', async () => {
    await put('big.rule.yaml', `${GOOD}#${'x'.repeat(300 * 1024)}`);
    const { rules, errors } = await loadRules(dir);
    expect(rules).toEqual([]);
    expect(errors[0]?.message).toMatch(/larger than/);
  });

  it('reports an unreadable file or folder and still loads the rest', async () => {
    await put('locked.rule.yaml', withId('locked'));
    await put('shut/x.rule.yaml', withId('shut'));
    await put('ok.rule.yaml', withId('ok'));
    await chmod(join(dir, 'locked.rule.yaml'), 0o000);
    await chmod(join(dir, 'shut'), 0o000);
    try {
      const { rules, errors } = await loadRules(dir);
      expect(rules.map((r) => r.rule.id)).toEqual(['ok']);
      expect(errors).toEqual([
        { path: 'shut', message: 'cannot read the folder (EACCES)' },
        { path: 'locked.rule.yaml', message: 'cannot read the file (EACCES)' },
      ]);
    } finally {
      await chmod(join(dir, 'shut'), 0o755);
    }
  });

  it('reads a single rule file', async () => {
    await put('one.rule.yaml', withId('one'));
    await put('other.rule.yaml', withId('other'));
    const { rules, errors } = await loadRules(join(dir, 'one.rule.yaml'));
    expect(errors).toEqual([]);
    expect(rules.map((r) => [r.path, r.rule.id])).toEqual([['one.rule.yaml', 'one']]);
  });

  it('refuses a single file without a rule file name', async () => {
    await put('one.yaml', withId('one'));
    const { rules, errors } = await loadRules(join(dir, 'one.yaml'));
    expect(rules).toEqual([]);
    expect(errors).toEqual([
      { path: join(dir, 'one.yaml'), message: 'a rule file name ends .rule.yaml or .rule.yml' },
    ]);
  });

  it('refuses a symbolic link given as the rule file', async () => {
    await put('one.rule.yaml', withId('one'));
    await symlink(join(dir, 'one.rule.yaml'), join(dir, 'link.rule.yaml'));
    const { rules, errors } = await loadRules(join(dir, 'link.rule.yaml'));
    expect(rules).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it('reports a missing folder', async () => {
    expect(await loadRules(join(dir, 'nope'))).toEqual({
      rules: [],
      errors: [{ path: join(dir, 'nope'), message: 'cannot read the folder (ENOENT)' }],
    });
  });

  it('returns nothing for an empty folder', async () => {
    expect(await loadRules(dir)).toEqual({ rules: [], errors: [] });
  });
});

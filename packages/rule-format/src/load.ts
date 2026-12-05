import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { MAX_RULE_FILE_BYTES, parseRuleFile, RuleFileError, type RuleFile } from './rule-file.ts';

export const RULE_FILE = /\.rule\.ya?ml$/;

export interface LoadedRules {
  rules: (RuleFile & { path: string })[];
  errors: { path: string; message: string }[];
}

const code = (e: unknown) =>
  e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : 'unknown error';

// Rule file paths under `dir`, relative to it and sorted. Symbolic links are skipped so a rules
// repo cannot point the Agent at files outside it; so are hidden files and folders, and
// node_modules.
async function ruleFiles(
  dir: string,
  errors: LoadedRules['errors'],
  root = dir,
): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    errors.push({
      path: relative(root, dir) || dir,
      message: `cannot read the folder (${code(e)})`,
    });
    return out;
  }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, e.name);
    if (e.isSymbolicLink() || e.name.startsWith('.') || e.name === 'node_modules') continue;
    if (e.isDirectory()) out.push(...(await ruleFiles(path, errors, root)));
    else if (e.isFile() && RULE_FILE.test(e.name)) out.push(relative(root, path));
  }
  return out;
}

// Reads one rule file, or every rule file under a folder. A bad or unreadable file or folder is
// reported, not fatal, so one mistake does not stop the other rules; two files with the same
// rule ID are both refused.
export async function loadRules(target: string): Promise<LoadedRules> {
  const result: LoadedRules = { rules: [], errors: [] };
  const single = await lstat(target).then(
    (s) => s.isFile(),
    () => false,
  );
  if (single && !RULE_FILE.test(target)) {
    result.errors.push({ path: target, message: 'a rule file name ends .rule.yaml or .rule.yml' });
    return result;
  }
  const dir = single ? dirname(target) : target;
  const paths = single ? [basename(target)] : await ruleFiles(dir, result.errors);
  for (const path of paths) {
    const full = join(dir, path);
    try {
      const stat = await lstat(full);
      if (stat.size > MAX_RULE_FILE_BYTES) {
        throw new RuleFileError(`rule file is larger than ${MAX_RULE_FILE_BYTES / 1024} KiB`);
      }
      result.rules.push({ ...parseRuleFile(await readFile(full, 'utf8')), path });
    } catch (e) {
      const message = e instanceof RuleFileError ? e.message : `cannot read the file (${code(e)})`;
      result.errors.push({ path, message });
    }
  }
  const seen = new Map<string, number>();
  for (const r of result.rules) seen.set(r.rule.id, (seen.get(r.rule.id) ?? 0) + 1);
  for (const r of result.rules.filter((x) => (seen.get(x.rule.id) ?? 0) > 1)) {
    result.errors.push({ path: r.path, message: `rule ID ${r.rule.id} is used by another file` });
  }
  result.rules = result.rules.filter((r) => seen.get(r.rule.id) === 1);
  return result;
}

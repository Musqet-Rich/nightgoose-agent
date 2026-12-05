import { LineCounter, parseDocument, visit } from 'yaml';

export class RuleFileError extends Error {
  override name = 'RuleFileError';
}

// Reads YAML strictly: core schema only, no duplicate keys, no aliases or merge keys, and any
// warning is an error, so a file means exactly what it shows. `what` names the file in errors.
export function parseStrictYaml(text: string, what: string): unknown {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, {
    lineCounter,
    schema: 'core',
    uniqueKeys: true,
    stringKeys: true,
    merge: false,
  });
  // Warnings count too: an unknown tag would otherwise be read as plain text.
  const [first] = [...doc.errors, ...doc.warnings];
  if (first) {
    const { line } = lineCounter.linePos(first.pos[0]);
    throw new RuleFileError(`not valid YAML at line ${String(line)}: ${first.code}`);
  }
  let alias = false;
  visit(doc, { Alias: () => void (alias = true) });
  if (alias) throw new RuleFileError(`${what} must not use YAML aliases`);
  return doc.toJS({ maxAliasCount: 0 });
}

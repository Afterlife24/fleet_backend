/**
 * Pure helpers for the AWS package (19.2). The frontend bundle secret scan lives in the frontend.
 * Kept free of I/O so the rules can be unit tested with in-memory file lists.
 */

/** Paths at the ZIP root the Elastic Beanstalk bundle must contain. */
export const REQUIRED_ENTRIES = ['Procfile', 'package.json', 'package-lock.json'] as const;
/** Directories that must contain at least one file. */
export const REQUIRED_DIRS = ['dist/'] as const;
/** Sources copied into the ZIP: [name in the ZIP, path relative to backend/]. API only; the frontend ships separately. */
export const PACKAGE_SOURCES: ReadonlyArray<readonly [string, string]> = [
  ['Procfile', 'Procfile'], ['package.json', 'package.json'], ['package-lock.json', 'package-lock.json'],
  ['dist', 'dist'], ['.platform', '.platform'],
];

const FORBIDDEN: { pattern: RegExp; reason: string }[] = [
  { pattern: /(^|\/)\.env(\..*)?$/i, reason: 'environment file' },
  { pattern: /(^|\/)node_modules\//i, reason: 'node_modules' },
  { pattern: /(^|\/)\.local-storage\//i, reason: 'local uploads' },
  { pattern: /(^|\/)storage-local\//i, reason: 'local uploads' },
  { pattern: /(^|\/)\.git\//i, reason: 'git metadata' },
  { pattern: /(^|\/)\.aws\//i, reason: 'AWS credentials' },
  { pattern: /(^|\/)credentials(\.[a-z]+)?$/i, reason: 'credentials file' },
  { pattern: /\.(pem|key|p12|pfx)$/i, reason: 'private key or certificate' },
  { pattern: /\.(sqlite|sqlite3|db|dump|backup|bak)$/i, reason: 'database file' },
  { pattern: /\.sql$/i, reason: 'SQL file (migrations are not shipped)' },
  { pattern: /\.(zip|tar|gz|tgz|7z|rar)$/i, reason: 'nested archive' },
  { pattern: /^(src|scripts|tests|migrations|shared)\//i, reason: 'source file' },
  { pattern: /(^|\/)_private\//i, reason: 'private reference material' },
  { pattern: /\.(pdf|docx?|xlsx?|pptx?)$/i, reason: 'source attachment' },
];

export interface PackageCheck {
  ok: boolean;
  problems: string[];
}

/** Validates the list of ZIP entry names (forward slashes, no leading slash). */
export function validatePackageEntries(entries: readonly string[]): PackageCheck {
  const problems: string[] = [];
  const names = entries.map((e) => e.replace(/\\/g, '/').replace(/^\/+/, ''));
  for (const name of names) {
    const hit = FORBIDDEN.find((f) => f.pattern.test(name));
    if (hit) problems.push(`forbidden entry (${hit.reason}): ${name}`);
  }
  for (const req of REQUIRED_ENTRIES) {
    if (!names.includes(req)) problems.push(`missing required entry: ${req}`);
  }
  for (const dir of REQUIRED_DIRS) {
    if (!names.some((n) => n.startsWith(dir) && !n.endsWith('/'))) problems.push(`missing required directory: ${dir}`);
  }
  if (!names.includes('dist/index.js')) problems.push('missing server entry point: dist/index.js');
  return { ok: problems.length === 0, problems };
}

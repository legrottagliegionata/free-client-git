const LANGUAGES: Record<string, string> = {
  java: 'java', ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup', xsd: 'markup', xsl: 'markup', xhtml: 'markup', css: 'css', scss: 'css', less: 'css',
  json: 'json', jsonc: 'json', webmanifest: 'json', sql: 'sql', yml: 'yaml', yaml: 'yaml', sh: 'bash', bash: 'bash', zsh: 'bash', properties: 'properties',
};

/** Linguaggio di un file secondo la sua estensione; null se non è tra quelli che si colorano. */
export function languageOf(path: string): string | null {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot < 0 ? null : LANGUAGES[name.slice(dot + 1)] ?? null;
}

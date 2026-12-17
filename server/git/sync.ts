import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ErrorCode, Operation, Replaced, Workspace } from '../../shared/api';
import { repoPaths } from '../workspace/discover';
import { configValues, currentRef, defaultRemote, moveHead, remoteNames, requireIdle, SHA, shaOf } from './branch-ops';
import { HEADS, integrationRef, isProtected, REMOTES, sentUpstream, shortName, type RefRow } from './branches';
import { headOf, invalid, lines, lockFailure, shortHash, words } from './commit';
import { lastFetch, noteFetch } from './last-fetch';
import { readRefs } from './read';
import { compareBranches, readFirstPush, readReplaced } from './replaced';
import { git, GitError, SilentError } from './run';
import type { Context } from './write';

/** Remoto e nome sul remoto del branch seguito, secondo git: il riferimento locale può avere un altro nome, e il remoto può contenere "/". */
async function trackingOf(path: string, row: RefRow): Promise<{ remote: string; branch: string } | null> {
  if (!row.upstream?.startsWith(REMOTES)) return null;
  const [remote, ref] = (await git(path, ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', row.ref])).trim().split('\0');
  return remote && ref?.startsWith(HEADS) ? { remote, branch: ref.slice(HEADS.length) } : null;
}

/**
 * Accesso rifiutato dal remoto. Git scrive per ultimo la propria riga d'errore: ciò che viene prima può essere di un hook o del server.
 */
function accessDenied(stderr: string): boolean {
  const all = lines(stderr).map((l) => l.trim());
  const end = all.findLastIndex((l) => /^(?:fatal|error): /.test(l));
  const own = all[end] ?? '';
  if (/^fatal: (?:Authentication failed for |could not read (?:Username|Password) for )/.test(own)) return true;
  if (/^fatal: unable to access .*The requested URL returned error: 40[13]/.test(own)) return true;
  return own === 'fatal: Could not read from remote repository.' && /Permission denied \(/.test(all[end - 1] ?? '');
}

/** Dopo quanto silenzio si ferma un fetch. Modificabile nei test, che non possono aspettare un minuto. */
export const limits = { silentMs: 60_000 };

const TAGS = 'refs/tags/';
const DENIED = 'il remoto ha rifiutato l\'accesso, controlla le credenziali o la chiave SSH';

/** Regola di fetch con la destinazione per intero, come la completa git: non quelle con "*", che in forma breve git non applica. */
function expandTarget(spec: string): string {
  const at = spec.indexOf(':') + 1;
  const target = spec.slice(at);
  if (at === 0 || target === '' || target.startsWith('refs/') || target.includes('*')) return spec;
  return `${spec.slice(0, at)}${/^(?:heads|tags|remotes)\//.test(target) ? 'refs/' : HEADS}${target}`;
}

/** Regole che applicano spec solo ai tag che qui non esistono; null se non resta nulla da chiedere. */
function onlyNewTags(spec: string, local: string[]): string[] | null {
  const [source, target] = spec.replace(/^\+/, '').split(':') as [string, string];
  if (!target.includes('*')) return local.includes(target) ? null : [`${source}:${target}`];
  const [before, after] = target.split('*') as [string, string];
  const taken = local.filter((tag) => tag.length >= before.length + after.length && tag.startsWith(before) && tag.endsWith(after));
  return [`${source}:${target}`, ...taken.map((tag) => `^${source.replace('*', () => tag.slice(before.length, tag.length - after.length))}`)];
}

async function fetchRemote(ctx: Context, remote: string): Promise<void> {
  const { path } = ctx.repo;
  const paths = await repoPaths(path);
  await lastFetch(paths); // da ricordare adesso: se questo fetch non riesce, git svuota il file con la data
  const configured = await configValues(path, `remote.${remote}.fetch`);
  const specs = configured.map(expandTarget);
  const target = (spec: string) => (spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : '');
  const tags = specs.filter((s) => target(s).startsWith(TAGS));
  const ignored = specs.filter((s) => target(s) !== '' && !target(s).startsWith(REMOTES) && !target(s).startsWith(TAGS));
  const excluded = specs.filter((s) => s.startsWith('^'));
  // Le regole passano dall'input: i tag da escludere possono essere migliaia.
  const runs: { flags: string[]; rules?: string[] }[] = [];
  if (tags.length === 0 && ignored.length === 0 && specs.every((s, i) => s === configured[i])) runs.push({ flags: ['--prune'] });
  else {
    const branches = specs.filter((s) => !tags.includes(s) && !ignored.includes(s) && !excluded.includes(s));
    const all = `+${HEADS}*:${REMOTES}${remote}/*`;
    if (ignored.length && !branches.includes(all)) branches.push(all);
    if (branches.length) runs.push({ flags: ['--prune'], rules: [...branches, ...excluded] });
    // I tag a parte: --prune eliminerebbe quelli che esistono solo qui, e una regola con "+" sposterebbe quelli diversi.
    const local = tags.length ? lines(await git(path, ['for-each-ref', '--format=%(refname)', TAGS])) : [];
    for (const spec of tags) {
      const rules = onlyNewTags(spec, local);
      // FETCH_HEAD resta quello dei branch: senza tag nuovi qui risulterebbe vuoto, come dopo un errore.
      if (rules) runs.push({ flags: ['--no-prune', '--no-write-fetch-head'], rules: [...rules, ...excluded] });
    }
  }
  if (ignored.length) {
    ctx.keepOutput?.();
    ctx.onOutput(`GitWorkspaces non applica queste regole di fetch di ${remote}: ${configured.filter((_, i) => ignored.includes(specs[i]!)).join(', ')}\n`);
  }
  try {
    for (const { flags, rules } of runs) {
      // --refmap vuoto: altrimenti git applica comunque le regole configurate, oltre a quelle indicate qui.
      // I submodule no: uno lento verrebbe fermato con tutto il resto, e "git submodule update" scarica da sé ciò che gli serve.
      // --progress: senza un terminale un trasferimento lungo tacerebbe, e sembrerebbe un remoto che non risponde.
      const args = ['fetch', '--progress', '--no-recurse-submodules', '--no-prune-tags', ...flags, ...(rules ? ['--refmap=', '--stdin'] : []), remote];
      await git(path, args, {
        mode: 'write', network: true, silentMs: limits.silentMs, unattended: ctx.unattended,
        // Con meno di 100 oggetti git userebbe unpack-objects, che senza un terminale tace anche con --progress.
        config: [['fetch.unpackLimit', '1'], ['transfer.unpackLimit', '1']],
        signal: ctx.signal, onOutput: ctx.onOutput, input: rules?.map((r) => `${r}\n`).join(''),
      });
    }
    await noteFetch(paths.commonDir);
  } catch (error) {
    if (!(error instanceof GitError) || error.code === 'cancelled') throw error;
    if (error instanceof SilentError) {
      ctx.onOutput(`Fermato: nessuna risposta da ${remote} per ${limits.silentMs / 1000} secondi\n`);
      throw new GitError('failed', `Fetch da ${remote} non riuscito: il remoto non ha risposto`, error.stderr);
    }
    const locked = await lockFailure(error.stderr);
    if (locked) throw locked;
    throw accessDenied(error.stderr)
      ? new GitError('auth', `Fetch da ${remote} non riuscito: ${DENIED}`, error.stderr)
      : new GitError('failed', `Fetch da ${remote} non riuscito: leggi l'output di git`, error.stderr);
  }
}

export async function fetchOperation(ctx: Context): Promise<string> {
  const remotes = await remoteNames(ctx.repo.path);
  if (remotes.length === 0) throw new GitError('noRemote', 'Il repository non ha un remoto');
  const failed = new Map<string, GitError>();
  for (const remote of remotes) {
    try { await fetchRemote(ctx, remote); } catch (error) {
      if (!(error instanceof GitError) || error.code === 'cancelled') throw error;
      failed.set(remote, error);
    }
  }
  if (failed.size === 0) return `Fetch completato da ${remotes.join(', ')}`;
  const errors = [...failed.values()];
  if (remotes.length === 1) throw errors[0]!;
  const done = remotes.filter((r) => !failed.has(r));
  const code = errors.every((e) => e.code === errors[0]!.code) ? errors[0]!.code : 'failed';
  throw new GitError(code, `Fetch non riuscito da ${[...failed.keys()].join(', ')}${done.length ? `; riuscito da ${done.join(', ')}` : ''}. Leggi l'output di git`);
}

export interface PullSource { row: RefRow; upstream: string; remote: string; /** Nome del branch sul remoto. */ branch: string; /** Nome leggibile: "origin/develop". */ name: string }

/** Da dove il branch corrente riceverebbe i commit, con i controlli che non richiedono la rete. */
export async function pullSource(path: string): Promise<PullSource> {
  await requireIdle(path);
  const branch = await currentRef(path);
  if (branch === null) return invalid('HEAD è staccato: passa a un branch prima di fare pull');
  if ((await remoteNames(path)).length === 0) throw new GitError('noRemote', 'Il repository non ha un remoto');
  const row = (await readRefs(path)).find((r) => r.ref === branch);
  const tracked = row ? await trackingOf(path, row) : null;
  if (!row?.upstream || !tracked) return invalid('Il branch corrente non segue un branch remoto: non c\'è nulla da cui fare pull');
  return { row, upstream: row.upstream, ...tracked, name: `${tracked.remote}/${tracked.branch}` };
}

export async function pullOperation(ctx: Context, op: Extract<Operation, { op: 'pull' }>): Promise<string> {
  const { path } = ctx.repo;
  const { row: { ref: branch }, upstream, remote, name } = await pullSource(path);
  const stale = (what: string) => new GitError('stale', `${what}: non è stato ricevuto nulla. Ricontrolla e riprova`);
  if (op.ref !== undefined && op.ref !== branch) throw stale(`Nel frattempo il branch attivo è cambiato, e adesso è ${shortName(branch)}`);
  const shown = upstream.slice(REMOTES.length);
  if (op.destination !== undefined && op.destination !== shown) throw stale(`Nel frattempo è cambiato il branch remoto seguito, che adesso è ${shown}`);
  await fetchRemote(ctx, remote);
  // Lo scaricamento può durare: nel frattempo un altro programma può aver cambiato branch.
  if (await currentRef(path) !== branch) throw new GitError('stale', 'Il branch corrente è cambiato durante lo scaricamento: riprova');
  const tip = await shaOf(path, upstream);
  if (tip === null) return invalid(`${name} non esiste più sul remoto`);
  const [ahead = 0, behind = 0] = words(await git(path, ['rev-list', '--left-right', '--count', `${branch}...${tip}`])).map(Number);
  if (behind === 0) return `Il branch è già aggiornato rispetto a ${name}`;
  if (ahead > 0) throw new GitError('diverged', `Il branch e ${name} sono divergenti (${ahead} commit solo qui, ${behind} solo sul remoto): il pull fa solo avanzamenti diretti`);
  const note = await moveHead(ctx, {
    args: ['merge', '--ff-only', '--no-squash', '--no-autostash', '--no-overwrite-ignore', tip],
    // Una strategia configurata (ours, per esempio) prevale su --ff-only e creerebbe un merge.
    config: [[`branch.${shortName(branch)}.mergeOptions`, ''], ['pull.twohead', 'ort']],
    arrived: async () => await headOf(path) === tip,
  });
  return `Avanzato di ${behind} commit da ${name}: ${await shortHash(path, tip)}${note}`;
}

interface PushTarget { remote: string; branch: string; /** Da impostare come branch seguito dopo l'invio. */ follow: boolean }

async function pushTarget(path: string, row: RefRow, tracked: { remote: string; branch: string } | null, integration: string | null): Promise<PushTarget> {
  const own = shortName(row.ref);
  if (sentUpstream(row, integration).sent && tracked && (tracked.branch === own || !isProtected(`${HEADS}${tracked.branch}`, integration))) {
    return { ...tracked, follow: false };
  }
  const remotes = await remoteNames(path);
  if (remotes.length === 0) throw new GitError('noRemote', 'Il repository non ha un remoto a cui inviare il branch');
  const remote = defaultRemote(remotes);
  if (remote === undefined) return invalid(`Ci sono più remoti (${remotes.join(', ')}) e nessuno si chiama origin: imposta il branch remoto da seguire, poi riprova`);
  return { remote, branch: own, follow: true };
}

/** Dove andrebbe un push del branch: la stessa regola del push vero. */
export async function pushDestination(path: string, row: RefRow, integration: string | null): Promise<PushTarget> {
  return pushTarget(path, row, await trackingOf(path, row), integration);
}

/** Ciò che va letto prima di un push, con le stesse parole nella tab, nell'anteprima del gruppo e nel controllo prima di inviare. */
export function pushWarning(row: RefRow, { remote, branch, follow }: PushTarget, refs: RefRow[], integration: string | null): string | null {
  const name = `${remote}/${branch}`;
  const exists = refs.some((r) => r.ref === `${REMOTES}${name}`);
  const shielded = isProtected(`${HEADS}${branch}`, integration);
  const warnings: string[] = [];
  if (shielded) warnings.push(`Push diretto su ${branch}`);
  if (!follow && sentUpstream(row, integration).gone) warnings.push(`${name} è stato eliminato dal remoto: il push lo ricrea`);
  if (follow && !exists) warnings.push(`Mai inviato: il push crea ${name}`);
  if (follow && exists && !shielded) warnings.push(`Non segue un branch remoto: il push va su ${name}, che esiste già`);
  if (branch !== shortName(row.ref)) warnings.push(`Il push va su ${name}, che ha un nome diverso`);
  return warnings.join('. ') || null;
}

/** Che cosa cambierebbe un push del branch, e dove. */
export async function readOutgoing(path: string, ref: string, ws: Workspace): Promise<Replaced> {
  const refs = await readRefs(path);
  const row = ref.startsWith(HEADS) ? refs.find((r) => r.ref === ref) : undefined;
  if (!row) return invalid('Il branch indicato non esiste');
  const integration = await integrationRef(path, ws);
  const target = await pushDestination(path, row, integration);
  const destination = `${target.remote}/${target.branch}`;
  const found = !target.follow && !row.gone ? await readReplaced(path, ref)
    : await readFirstPush(path, row.sha, target.remote, refs.find((r) => r.ref === `${REMOTES}${destination}`)?.sha ?? null);
  return { ...found, destination, warning: pushWarning(row, target, refs, integration) };
}

interface PushLine { flag: string; summary: string }

/** Righe di --porcelain del nostro refspec. Un hook può imitarle: con un solo indirizzo vale l'ultima, scritta da git dopo l'hook; con più indirizzi solo se sono quante ci si aspetta. */
function pushResults(stdout: string, refspec: string, urls: number): PushLine[] {
  const own = stdout.split('\n').filter((l) => l.slice(1).startsWith(`\t${refspec}\t`)).map((l) => ({ flag: l[0]!, summary: l.slice(refspec.length + 3) }));
  return urls === 1 ? own.slice(-1) : own.length === urls ? own : [];
}

/**
 * Come si è fermato git, secondo il suo registro: l'output non basta, perché un hook può scrivere qualunque cosa.
 * "reported": l'hook è passato e git è arrivato in fondo (codice 1; con una fatal sarebbe 128), quindi ha scritto l'esito di ogni riferimento.
 */
async function pushEnd(trace: string): Promise<'hook' | 'reported' | 'unknown'> {
  try {
    const events = lines(await readFile(trace, 'utf8')).map((l) => JSON.parse(l) as Record<string, unknown>);
    // Nello stesso file scrivono anche i git avviati dagli hook, con un altro sid.
    const own = events.filter((e) => e.sid === events[0]!.sid);
    const hooks = new Set(own.filter((e) => e.event === 'child_start' && e.hook_name === 'pre-push').map((e) => e.child_id));
    if (own.some((e) => e.event === 'child_exit' && hooks.has(e.child_id) && e.code !== 0)) return 'hook';
    return own.some((e) => e.event === 'exit' && e.code === 1) ? 'reported' : 'unknown';
  } catch { return 'unknown'; }
}

const REMOTE_CHECK_MS = 10_000;

/** Commit attuale del branch sul remoto, chiesto al remoto: null se non esiste, undefined se non si può sapere. */
async function remoteTip(ctx: Context, target: PushTarget, pushUrl: string): Promise<string | null | undefined> {
  const { path } = ctx.repo;
  const ref = `${HEADS}${target.branch}`;
  try {
    const same = (await git(path, ['remote', 'get-url', target.remote])).trim() === pushUrl;
    const out = await git(path, ['ls-remote', same ? target.remote : pushUrl, ref], { signal: ctx.signal, network: true, timeoutMs: REMOTE_CHECK_MS });
    return lines(out).map((l) => l.split('\t')).find(([, name]) => name === ref)?.[0] ?? null;
  } catch { return undefined; }
}

async function isAncestor(path: string, older: string, newer: string): Promise<boolean> {
  try { await git(path, ['merge-base', '--is-ancestor', older, newer]); return true; } catch { return false; }
}

interface Push { op: Extract<Operation, { op: 'push' | 'forcePush' }>; target: PushTarget; refspec: string; urls: string[]; trace: string; /** Il branch accetta un push forzato. */ forceable: boolean; }

/**
 * L'esito di un push che git non ha concluso con successo. Dipende solo dalla riga di git per il nostro refspec e da dove punta il
 * remoto adesso. Restituisce le righe di git se entrambi confermano l'invio, altrimenti lancia l'errore:
 *
 *   riga di git    | remoto al nostro commit | altro commit o assente | non leggibile
 *   riuscito       | inviato                 | failed, "segnalato"    | failed, "segnalato"
 *   rifiutato      | failed                  | rejected               | failed
 *   nessuna        | failed, o auth se il remoto ha rifiutato l'accesso; il motivo è l'hook, l'accesso o un'interruzione
 *   (annullato)    | cancelled, qualunque sia il resto
 *
 * Con più indirizzi vale lo stesso, contando righe e indirizzi.
 */
async function settlePush(ctx: Context, { op, target, refspec, urls, trace, forceable }: Push, error: GitError): Promise<PushLine[]> {
  const { path } = ctx.repo;
  const name = `${target.remote}/${target.branch}`;
  const fail = (code: ErrorCode, message: string) => new GitError(code, message, error.stderr);
  const doubt = (found: GitError) => Object.assign(found, { uncertain: true });
  const uncertain = () => doubt(fail('cancelled', `Push annullato, ma ${name} potrebbe averlo già ricevuto: fai fetch per controllare`));
  if (error.code === 'cancelled') throw uncertain();
  const end = await pushEnd(trace);
  const tips = await Promise.all(urls.map((url) => remoteTip(ctx, target, url)));
  if (ctx.signal.aborted) throw uncertain();

  const own = end === 'reported' ? pushResults(error.stdout, refspec, urls.length) : [];
  const accepted = own.filter((r) => r.flag !== '!').length;
  const arrived = tips.filter((t) => t === op.sha).length;
  const unread = tips.filter((t) => t === undefined).length;
  const [tip] = tips;
  const several = urls.length > 1;
  const pending = '. Se l\'invio era già iniziato, fai fetch per controllare';
  // Solo dove punta il remoto adesso: il riferimento remoto locale può mancare, o descrivere un altro repository.
  const state = several ? `${target.remote} ha più indirizzi: ${target.branch} è a questo commit su ${arrived} di ${urls.length}${unread ? `, ${unread} non ${unread === 1 ? 'controllabile' : 'controllabili'}` : ''}`
    : arrived ? `${name} ha già questo commit: fai fetch per aggiornare`
    : unread ? `Non è stato possibile controllare ${name}`
    : `${name} non è a questo commit`;

  if (accepted === urls.length && arrived === urls.length) return own;
  if (accepted > arrived) throw doubt(fail('failed', `Git ha segnalato che ${name} ha ricevuto il commit, ma non è stato possibile confermarlo: fai fetch per controllare${several ? `. ${state}` : ''}`));
  if (end === 'hook') throw fail('failed', `L'hook pre-push ha fermato il push: leggi l'output. ${state}`);
  if (several) throw doubt(fail('failed', `Il push su ${name} non risulta confermato da tutti gli indirizzi: leggi l'output di git. ${state}${pending}`));
  if (own.some((r) => /^\[(?:remote )?rejected\]/.test(r.summary))) {
    const refused = `Il push su ${name} è stato rifiutato: leggi l'output di git. `;
    if (arrived || unread) throw fail('failed', refused + state);
    if (op.op === 'forcePush' && tip !== op.remoteSha) throw fail('rejected', `${refused}${name} non è più al commit mostrato: fai fetch e ricontrolla prima di sostituirlo`);
    if (op.op === 'push' && tip && !await isAncestor(path, tip, op.sha)) {
      // Il commit del remoto può non esserci in questa copia: allora di sicuro non è mai passato da qui.
      const found = forceable ? await compareBranches(path, op.ref, op.sha, tip).catch(() => null) : null;
      throw fail('rejected', refused + (found?.integrated && !found.lost.size
        ? found.previous ? `${name} ha ancora la versione precedente degli stessi commit: un push forzato la sostituisce` : `${name} ha solo commit che hai già riscritto o tolto qui: un push forzato li sostituisce`
        : `${name} contiene commit che qui mancano: fai fetch e integrali prima di riprovare`));
    }
    throw fail('rejected', refused + state);
  }
  if (accessDenied(error.stderr)) throw fail('auth', `Push su ${name} non riuscito: ${DENIED}. ${state}`);
  throw doubt(fail('failed', `Il push su ${name} si è interrotto: leggi l'output di git. ${state}${arrived ? '' : pending}`));
}

/** Come git push -u, che però non funziona quando si invia un hash. */
async function setUpstream(path: string, branch: string, target: PushTarget): Promise<boolean> {
  try {
    await git(path, ['config', '--replace-all', `branch.${branch}.remote`, target.remote], { mode: 'write' });
    await git(path, ['config', '--replace-all', `branch.${branch}.merge`, `${HEADS}${target.branch}`], { mode: 'write' });
    return true;
  } catch { return false; }
}

export async function pushOperation(ctx: Context, op: Extract<Operation, { op: 'push' | 'forcePush' }>): Promise<string> {
  const { path } = ctx.repo;
  if (op.ref === 'HEAD') return invalid('HEAD è staccato: non c\'è un branch da inviare. Crea prima un branch');
  const refs = await readRefs(path);
  const row = op.ref.startsWith(HEADS) ? refs.find((r) => r.ref === op.ref) : undefined;
  if (!row) return invalid('Il branch da inviare non esiste');
  const integration = await integrationRef(path, ctx.ws);
  const tracked = await trackingOf(path, row);
  const shielded = [row.ref, row.upstream, tracked && `${HEADS}${tracked.branch}`].some((ref) => ref && isProtected(ref, integration));
  const followed = tracked !== null && !row.gone;
  if (op.op === 'forcePush') {
    if (shielded) throw new GitError('protected', 'Il push forzato non è permesso sul branch di integrazione, né su develop, master e main');
    if (!SHA.test(op.remoteSha) || /^0+$/.test(op.remoteSha)) return invalid('Il commit remoto da sostituire non è valido');
    if (!followed) return invalid('Il branch non segue un branch remoto esistente: non c\'è nulla da sostituire');
  }
  const target = await pushTarget(path, row, tracked, integration);
  const name = `${target.remote}/${target.branch}`;
  if (op.destination !== undefined && op.destination !== name) throw new GitError('stale', `Nel frattempo è cambiata la destinazione, che adesso è ${name}: nulla è stato inviato. Ricontrolla e riprova`);
  if (op.op === 'push' && op.warning !== undefined) {
    const now = pushWarning(row, target, refs, integration);
    if (now !== op.warning) throw new GitError('stale', `La situazione è cambiata nel frattempo${now === null ? '' : `. ${now}`}. Nulla è stato inviato: ricontrolla e riprova`);
  }
  // on-demand e only invierebbero anche i submodule: di quella configurazione si tiene solo il controllo.
  const submodules = ['check', 'on-demand', 'only'].includes((await configValues(path, 'push.recurseSubmodules')).at(-1) ?? '') ? 'check' : 'no';
  const urls = lines(await git(path, ['remote', 'get-url', '--push', '--all', target.remote]));
  // Si invia l'hash, non il nome: tra il nostro controllo e la lettura di git il branch potrebbe muoversi.
  const refspec = `${op.sha}:${HEADS}${target.branch}`;
  const args = [
    'push', '--porcelain', '--no-follow-tags', `--recurse-submodules=${submodules}`,
    ...(op.op === 'forcePush' ? ['--no-force-if-includes', `--force-with-lease=${HEADS}${target.branch}:${op.remoteSha}`] : []),
    target.remote, refspec,
  ];
  if (await shaOf(path, op.ref) !== op.sha) throw new GitError('stale', 'Il branch è cambiato nel frattempo: nulla è stato inviato. Ricontrolla e riprova');
  if (ctx.signal.aborted) throw new GitError('cancelled', 'Operazione annullata');

  let note = '';
  let results: PushLine[];
  const dir = await mkdtemp(join(tmpdir(), 'gitworkspaces-push-'));
  const trace = join(dir, 'trace');
  try {
    await writeFile(trace, '', { mode: 0o600 });
    const out = await git(path, args, {
      mode: 'write', network: true, signal: ctx.signal, onOutput: ctx.onOutput, trace,
      // Con mirror git rifiuta qualunque refspec.
      config: [[`remote.${target.remote}.mirror`, 'false']],
    });
    results = pushResults(out, refspec, urls.length);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    results = await settlePush(ctx, { op, target, refspec, urls, trace, forceable: !shielded && followed }, error);
    ctx.keepOutput?.();
    note = ' (il remoto lo ha ricevuto, poi la connessione si è interrotta: controlla l\'output)';
  } finally {
    // L'esito del push è già deciso: una cartella temporanea rimasta non deve cambiarlo.
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
  if (target.follow && !await setUpstream(path, shortName(op.ref), target)) note += `, ma non è stato possibile impostare ${name} come branch seguito`;
  const short = await shortHash(path, op.sha);
  // "*": git ha creato il branch, che secondo l'ultimo fetch (e quindi secondo chi ha chiesto il push) esisteva già.
  const existed = target.follow ? refs.some((r) => r.ref === `${REMOTES}${name}`) : !row.gone;
  const created = results.filter((r) => r.flag === '*').length;
  if (existed && created) {
    note += urls.length === 1 ? `. ${name} non esisteva più sul remoto ed è stato ricreato` : `. ${name} non esisteva su ${created} indirizzi di ${urls.length} ed è stato creato`;
  }
  if (note) ctx.caution?.();
  if (results.length === urls.length && results.every((r) => r.flag === '=')) return `${name} è già aggiornato: ${short}${note}`;
  return `${op.op === 'forcePush' ? 'Push forzato' : 'Push'} su ${name}: ${short}${note}`;
}

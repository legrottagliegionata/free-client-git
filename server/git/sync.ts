import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Operation } from '../../shared/api';
import { configValues, currentRef, moveHead, remoteNames, requireIdle, SHA, shaOf } from './branch-ops';
import { HEADS, integrationRef, isProtected, REMOTES, sentUpstream, shortName, type RefRow } from './branches';
import { headOf, invalid, lines, lockFailure, shortHash, words } from './commit';
import { readRefs } from './read';
import { git, GitError } from './run';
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

const DENIED = 'il remoto ha rifiutato l\'accesso, controlla le credenziali o la chiave SSH';

/** Regola di fetch con la destinazione per intero, come la completa git. In forma breve --prune non la riconosce ed elimina il riferimento. */
function expandTarget(spec: string): string {
  const at = spec.indexOf(':') + 1;
  const target = spec.slice(at);
  if (at === 0 || target === '' || target.startsWith('refs/')) return spec;
  return `${spec.slice(0, at)}${/^(?:heads|tags|remotes)\//.test(target) ? 'refs/' : HEADS}${target}`;
}

async function fetchRemote(ctx: Context, remote: string): Promise<void> {
  const { path } = ctx.repo;
  const configured = await configValues(path, `remote.${remote}.fetch`);
  const specs = configured.map(expandTarget);
  const target = (spec: string) => (spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : '');
  const tags = specs.filter((s) => target(s).startsWith('refs/tags/'));
  const ignored = specs.filter((s) => target(s) !== '' && !target(s).startsWith(REMOTES) && !target(s).startsWith('refs/tags/'));
  // --refmap vuoto: altrimenti git applica comunque le regole configurate, oltre a quelle indicate qui.
  const only = (list: string[]) => ['--refmap=', remote, ...list];
  const runs: string[][] = [];
  if (tags.length === 0 && ignored.length === 0 && specs.every((s, i) => s === configured[i])) runs.push(['--prune', remote]);
  else {
    // --prune con una regola per i tag eliminerebbe quelli che esistono solo qui: i tag si scaricano a parte, senza.
    if (tags.length) runs.push(['--no-prune', ...only(tags)]);
    const rest = specs.filter((s) => !tags.includes(s) && !ignored.includes(s));
    const all = `+${HEADS}*:${REMOTES}${remote}/*`;
    const branches = ignored.length && !rest.includes(all) ? [...rest, all] : rest;
    if (branches.length) runs.push(['--prune', ...only(branches)]);
  }
  if (ignored.length) ctx.onOutput(`Regole di fetch di ${remote} ignorate, perché scriverebbero fuori da refs/remotes/ e refs/tags/: ${configured.filter((_, i) => ignored.includes(specs[i]!)).join(', ')}\n`);
  try {
    for (const args of runs) await git(path, ['fetch', '--no-prune-tags', ...args], { mode: 'write', signal: ctx.signal, onOutput: ctx.onOutput });
  } catch (error) {
    if (!(error instanceof GitError) || error.code === 'cancelled') throw error;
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

export async function pullOperation(ctx: Context): Promise<string> {
  const { path } = ctx.repo;
  await requireIdle(path);
  const branch = await currentRef(path);
  if (branch === null) return invalid('HEAD è staccato: passa a un branch prima di fare pull');
  if ((await remoteNames(path)).length === 0) throw new GitError('noRemote', 'Il repository non ha un remoto');
  const row = (await readRefs(path)).find((r) => r.ref === branch);
  const tracked = row ? await trackingOf(path, row) : null;
  if (!row?.upstream || !tracked) return invalid('Il branch corrente non segue un branch remoto: non c\'è nulla da cui fare pull');
  const name = `${tracked.remote}/${tracked.branch}`;
  await fetchRemote(ctx, tracked.remote);
  // Lo scaricamento può durare: nel frattempo un altro programma può aver cambiato branch.
  if (await currentRef(path) !== branch) throw new GitError('stale', 'Il branch corrente è cambiato durante lo scaricamento: riprova');
  const tip = await shaOf(path, row.upstream);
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
  const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0]! : null;
  if (remote === null) return invalid(`Ci sono più remoti (${remotes.join(', ')}) e nessuno si chiama origin: imposta il branch remoto da seguire, poi riprova`);
  return { remote, branch: own, follow: true };
}

/** Righe di --porcelain del nostro refspec, una per indirizzo. Gli hook scrivono sullo stesso output, ma git scrive i suoi blocchi "To" dopo di loro. */
function pushResults(stdout: string, refspec: string, urls: number): { flag: string; summary: string }[] {
  const all = stdout.split('\n');
  const starts = all.flatMap((l, i) => (l.startsWith('To ') ? [i] : [])).slice(-urls);
  return starts.flatMap((start, n) => {
    const line = all.slice(start + 1, starts[n + 1]).find((l) => l.slice(1).startsWith(`\t${refspec}\t`));
    return line === undefined ? [] : [{ flag: line[0]!, summary: line.slice(refspec.length + 3) }];
  });
}

/**
 * Come si è fermato git, secondo il suo registro: l'output non basta, perché un hook può scrivere qualunque cosa.
 * "reported": l'hook è passato e git ha scritto l'esito di ogni riferimento, quindi l'ultimo blocco "To" è suo.
 */
async function pushEnd(trace: string): Promise<'hook' | 'reported' | 'unknown'> {
  try {
    const events = lines(await readFile(trace, 'utf8')).map((l) => JSON.parse(l) as Record<string, unknown>);
    // Nello stesso file scrivono anche i git avviati dagli hook, con un altro sid.
    const own = events.filter((e) => e.sid === events[0]!.sid);
    const hooks = new Set(own.filter((e) => e.event === 'child_start' && e.hook_name === 'pre-push').map((e) => e.child_id));
    if (own.some((e) => e.event === 'child_exit' && hooks.has(e.child_id) && e.code !== 0)) return 'hook';
    return own.some((e) => e.event === 'error' && String(e.fmt).startsWith('failed to push some refs')) ? 'reported' : 'unknown';
  } catch { return 'unknown'; }
}

const REMOTE_CHECK_MS = 10_000;

/** Commit attuale del branch sul remoto, chiesto al remoto: null se non esiste, undefined se non si può sapere. */
async function remoteTip(ctx: Context, target: PushTarget, pushUrl: string): Promise<string | null | undefined> {
  const { path } = ctx.repo;
  const ref = `${HEADS}${target.branch}`;
  try {
    const same = (await git(path, ['remote', 'get-url', target.remote])).trim() === pushUrl;
    const out = await git(path, ['ls-remote', same ? target.remote : pushUrl, ref], { signal: ctx.signal, timeoutMs: REMOTE_CHECK_MS });
    return lines(out).map((l) => l.split('\t')).find(([, name]) => name === ref)?.[0] ?? null;
  } catch { return undefined; }
}

async function isAncestor(path: string, older: string, newer: string): Promise<boolean> {
  try { await git(path, ['merge-base', '--is-ancestor', older, newer]); return true; } catch { return false; }
}

interface Push { op: Extract<Operation, { op: 'push' | 'forcePush' }>; target: PushTarget; refspec: string; urls: string[]; trace: string; }

/**
 * Git non ha dato esito positivo: il remoto può aver ricevuto tutto lo stesso. Restituisce normalmente solo se il push è confermato
 * sia da git sia dal remoto; altrimenti lancia l'errore, senza affermare ciò che non si è verificato.
 */
async function settlePush(ctx: Context, { op, target, refspec, urls, trace }: Push, error: GitError): Promise<void> {
  const { path } = ctx.repo;
  const name = `${target.remote}/${target.branch}`;
  const { stderr } = error;
  const uncertain = () => new GitError('cancelled', `Push annullato, ma ${name} potrebbe averlo già ricevuto: fai fetch per controllare`, stderr);
  if (error.code === 'cancelled') throw uncertain();
  const end = await pushEnd(trace);
  const tips = await Promise.all(urls.map((url) => remoteTip(ctx, target, url)));
  if (ctx.signal.aborted) throw uncertain();
  const result = end === 'reported' ? pushResults(error.stdout, refspec, urls.length) : [];
  const denied = accessDenied(stderr);
  // Senza un motivo esplicito la connessione può essere caduta con il remoto ancora al lavoro.
  const explicit = end === 'hook' || denied || (result.length === urls.length && result.every((r) => r.flag !== '!' || /^\[(?:remote )?rejected\]/.test(r.summary)));
  const pending = explicit ? '' : '. L\'invio potrebbe ancora completarsi: fai fetch per controllare';
  if (urls.length > 1) {
    const at = tips.filter((t) => t === op.sha).length;
    const unknown = tips.filter((t) => t === undefined).length;
    const unread = unknown ? `, ${unknown} non ${unknown === 1 ? 'controllabile' : 'controllabili'}` : '';
    const stopped = end === 'hook' ? 'l\'hook pre-push ha fermato il push' : 'il push non è andato a buon fine';
    throw new GitError('failed', `${target.remote} ha più indirizzi e ${stopped}: leggi l'output di git. ${target.branch} è a questo commit su ${at} di ${urls.length}${unread}${pending}`, stderr);
  }
  const tip = tips[0];
  const own = result[0];
  if (own && own.flag !== '!' && tip === op.sha) return;

  // Solo dove punta il remoto adesso: il riferimento remoto locale può mancare, o descrivere un altro repository.
  const state = tip === op.sha ? `${name} ha già questo commit: fai fetch per aggiornare`
    : `${tip === undefined ? `Non è stato possibile controllare ${name}` : `${name} non è a questo commit`}${pending}`;

  if (end === 'hook') throw new GitError('failed', `L'hook pre-push ha fermato il push: leggi l'output. ${state}`, stderr);
  if (denied) throw new GitError('auth', `Push su ${name} non riuscito: ${DENIED}. ${state}`, stderr);
  if (own?.flag === '!' && tip !== undefined && tip !== op.sha) {
    if (own.summary.startsWith('[remote rejected]')) throw new GitError('rejected', `Il remoto ha rifiutato il push su ${name}: leggi l'output di git. ${state}`, stderr);
    if (op.op === 'forcePush' && tip !== op.remoteSha) {
      throw new GitError('rejected', `${name} non è più al commit mostrato: fai fetch e ricontrolla prima di sostituirlo`, stderr);
    }
    if (op.op === 'push' && tip !== null && !await isAncestor(path, tip, op.sha)) {
      throw new GitError('rejected', `${name} contiene commit che qui mancano: fai fetch e integrali prima di riprovare`, stderr);
    }
  }
  throw new GitError('failed', `Il push su ${name} non è riuscito: leggi l'output di git. ${state}`, stderr);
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
  if (op.op === 'forcePush') {
    const names = [row.ref, row.upstream, tracked && `${HEADS}${tracked.branch}`];
    if (names.some((ref) => ref && isProtected(ref, integration))) {
      throw new GitError('protected', 'Il push forzato non è permesso sul branch di integrazione, né su develop, master e main');
    }
    if (!SHA.test(op.remoteSha) || /^0+$/.test(op.remoteSha)) return invalid('Il commit remoto da sostituire non è valido');
    if (!tracked || row.gone) return invalid('Il branch non segue un branch remoto esistente: non c\'è nulla da sostituire');
  }
  const target = await pushTarget(path, row, tracked, integration);
  const name = `${target.remote}/${target.branch}`;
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
  let upToDate = false;
  const dir = await mkdtemp(join(tmpdir(), 'gitworkspaces-push-'));
  const trace = join(dir, 'trace');
  try {
    await writeFile(trace, '', { mode: 0o600 });
    const out = await git(path, args, {
      mode: 'write', signal: ctx.signal, onOutput: ctx.onOutput, trace,
      // Con mirror git rifiuta qualunque refspec.
      config: [[`remote.${target.remote}.mirror`, 'false']],
    });
    const results = pushResults(out, refspec, urls.length);
    upToDate = results.length === urls.length && results.every((r) => r.flag === '=');
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    await settlePush(ctx, { op, target, refspec, urls, trace }, error);
    note = ' (il remoto lo ha ricevuto, poi la connessione si è interrotta: controlla l\'output)';
  } finally {
    // L'esito del push è già deciso: una cartella temporanea rimasta non deve cambiarlo.
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
  if (target.follow && !await setUpstream(path, shortName(op.ref), target)) note += `, ma non è stato possibile impostare ${name} come branch seguito`;
  const short = await shortHash(path, op.sha);
  if (upToDate) return `${name} è già aggiornato: ${short}${note}`;
  return `${op.op === 'forcePush' ? 'Push forzato' : 'Push'} su ${name}: ${short}${note}`;
}

import { TestBed } from '@angular/core/testing';
import { startServer } from '../../../../server/http/server';
import type { GroupAction, RepoStatus } from '../../../../shared/api';
import { cleanupFixtures, makeRepo, type TestRepo } from '../../../../test/fixtures';
import { Api } from '../core/api';
import { workspace } from '../testing/fake-api';
import { pullState, pushState } from './push-state';

type Server = Awaited<ReturnType<typeof startServer>>;

/** La tab di un repository e l'anteprima di gruppo parlano dello stesso push e dello stesso pull: qui si controlla che dicano lo stesso. */
describe('i pulsanti della tab e l\'anteprima di gruppo del server vero', () => {
  let server: Server;
  let api: Api;

  beforeAll(async () => {
    const repo = await makeRepo({ remote: true, branch: 'develop' });
    server = await startServer({ port: 0, webDir: repo.path });
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (path: string, init: RequestInit) => real(new URL(path, `http://127.0.0.1:${server.port}`), init));
    localStorage.clear();
    history.replaceState(null, '', `/#c=${server.newCode()}`);
    TestBed.resetTestingModule();
    api = TestBed.inject(Api);
    await api.openSession();
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    localStorage.clear();
    await server.close();
    cleanupFixtures();
  });

  const start = (repo: TestRepo, name: string) => { repo.git('switch', '-q', '--no-track', '-c', name, 'origin/develop'); repo.commit(`${name} uno`); repo.commit(`${name} due`); };
  const sent = (repo: TestRepo, name: string) => { start(repo, name); repo.git('push', '-q', '-u', 'origin', name); };
  /** Toglie al branch il suo ultimo commit, che resta sul remoto. */
  const back = (repo: TestRepo) => repo.git('reset', '-q', '--hard', 'HEAD~1');

  /** Ogni stato in cui si può trovare il branch attivo, con il nome del branch. */
  const STATES: Record<string, (repo: TestRepo) => void> = {
    'da-inviare': (r) => { sent(r, 'da-inviare'); r.commit('ancora'); },
    allineato: (r) => sent(r, 'allineato'),
    indietro: (r) => { sent(r, 'indietro'); back(r); },
    divergente: (r) => { sent(r, 'divergente'); back(r); r.commit('altro'); },
    riscritto: (r) => { sent(r, 'riscritto'); r.git('commit', '-q', '--amend', '-m', 'corretto'); },
    'mai-inviato': (r) => start(r, 'mai-inviato'),
    // F3: non segue nulla, ma sul remoto quel nome c'è già. Con altri commit, oppure no.
    'gia-sul-remoto': (r) => { sent(r, 'gia-sul-remoto'); r.git('branch', '-q', '--unset-upstream'); back(r); r.commit('altro'); },
    'gia-sul-remoto-avanti': (r) => { sent(r, 'gia-sul-remoto-avanti'); r.git('branch', '-q', '--unset-upstream'); r.commit('ancora'); },
    // F4: come lo crea "git worktree add -b x … origin/develop".
    'nato-da-develop': (r) => { start(r, 'nato-da-develop'); r.git('branch', '-q', '-u', 'origin/develop'); },
    'nato-da-develop-indietro': (r) => { r.git('switch', '-q', '--no-track', '-c', 'nato-da-develop-indietro', 'origin/develop~1'); r.commit('mio'); r.git('branch', '-q', '-u', 'origin/develop'); },
    // F8: il branch remoto ha un altro nome.
    rinominato: (r) => { sent(r, 'vecchio-nome'); r.git('branch', '-q', '-m', 'rinominato'); r.commit('ancora'); },
    'rinominato-indietro': (r) => { sent(r, 'vecchio-nome-2'); r.git('branch', '-q', '-m', 'rinominato-indietro'); back(r); },
    eliminato: (r) => { sent(r, 'eliminato'); r.git('push', '-q', 'origin', '--delete', 'eliminato'); },
    main: (r) => { sent(r, 'main'); r.commit('protetto'); },
    master: (r) => start(r, 'master'),
    develop: (r) => { r.git('switch', '-q', 'develop'); r.commit('diretto'); },
  };

  const SAID: Record<string, string> = {
    'da-inviare': 'selezionato', allineato: 'assente', divergente: 'divergenti', 'mai-inviato': 'il push crea', 'gia-sul-remoto': 'esiste già', 'nato-da-develop': 'il push crea',
    rinominato: 'nome diverso', eliminato: 'lo ricrea', main: 'Push diretto', develop: 'Push diretto',
  };

  async function look(name: string) {
    const repo = await makeRepo({ remote: true, branch: 'develop' });
    repo.commit('secondo di develop');
    repo.git('push', '-q', 'origin', 'develop');
    STATES[name]!(repo);
    expect(repo.git('branch', '--show-current').trim()).toBe(name);
    await api.saveWorkspaces([workspace('w1', { roots: [], extra: [repo.path] })]);
    const [{ id } = { id: '' }] = await api.repos('w1');
    let status: RepoStatus | undefined;
    for await (const line of api.status('w1')) status = line;
    const info = (await api.branches('w1', id)).find((b) => b.ref === `refs/heads/${name}`);
    const row = async (action: GroupAction) => (await api.groupPreview('w1', action, [{ repo: id, ref: null, sha: null }]))[0];
    return { status: status!, info, plan: await api.replaced('w1', id, `refs/heads/${name}`), row };
  }

  it.each(Object.keys(STATES))('push da %s: stessa destinazione, stessi commit e stesso avviso', async (name) => {
    const { status, info, plan, row } = await look(name);
    const push = pushState(status, info, plan);
    const there = await row('push');
    // Lo stato è davvero quello che dice il nome: altrimenti la prova non direbbe nulla.
    if (SAID[name] !== undefined) expect(there?.warning ?? there?.skip ?? (there ? 'selezionato' : 'assente')).toContain(SAID[name]);
    // Qui i divergenti si distinguono di più: per il gruppo sono sempre saltati.
    const apart = ['force', 'diverged', 'rewritten'].includes(push.kind);
    const here = apart ? 'saltato' : push.why !== null ? null : { destination: push.destination, commits: push.count, warning: push.warning };
    expect(here).toEqual(!there ? null : there.skip !== null ? 'saltato' : { destination: there.destination, commits: there.commits, warning: there.warning });
    // Ciò che il gruppo non seleziona da sé, la tab lo chiede. Creare un branch mai inviato no: lo dice già il pulsante.
    if (there && there.skip === null) expect(push.asks || push.kind === 'publish').toBe(there.warning !== null);
  });

  it.each(Object.keys(STATES))('pull su %s: si può quando il gruppo lo selezionerebbe, dallo stesso branch remoto', async (name) => {
    const { status, info, row } = await look(name);
    const pull = pullState(status, info);
    const there = (await row('pull'))!;
    if (name.startsWith('nato-da-develop')) expect([status.upstream, status.ahead, status.behind, pull.why !== null]).toEqual([null, 0, 0, true]);
    if (there.selected) expect([pull.why, pull.count, status.upstream]).toEqual([null, there.commits, there.destination]);
    // Con un altro nome il gruppo avvisa e non seleziona; la tab mostra da dove arrivano i commit, e di un branch che segue develop non ne propone.
    else if (there.warning === null) expect(pull.why !== null || pull.count === 0 || status.ahead > 0).toBe(true);
    else expect(pull.renamed || pull.why !== null).toBe(true);
  });
});

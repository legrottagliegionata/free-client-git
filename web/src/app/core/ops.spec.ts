import { TestBed } from '@angular/core/testing';
import type { Operation } from '../../../../shared/api';
import { FakeApi, repo, status, workspace } from '../testing/fake-api';
import { cleanup } from '../testing/render';
import { Api, ApiError } from './api';
import { Drafts } from './drafts';
import { Ops } from './ops';
import { Store } from './store';

describe('operazioni su un repository', () => {
  let api: FakeApi;
  let ops: Ops;
  const settle = async () => { for (let n = 0; n < 6; n++) { await new Promise((ok) => setTimeout(ok)); TestBed.tick(); } };
  const until = (check: () => void) => vi.waitFor(async () => { await settle(); check(); }, 4_000);
  /** Come una pagina appena aperta, o ricaricata: la memoria della scheda resta. */
  const load = async () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: Api, useValue: api }] });
    await TestBed.inject(Store).start();
    ops = TestBed.inject(Ops);
    await settle();
  };
  beforeEach(async () => {
    api = new FakeApi();
    api.add(workspace('w1'), [repo('a'), repo('b')]);
    await load();
  });
  afterEach(() => { cleanup(); sessionStorage.clear(); });
  const commit = { op: 'commit', message: 'feat: uno', amend: false } as const;

  it('una alla volta per repository: una seconda non parte; in un altro repository sì', async () => {
    const release = api.hold('end:commit');
    const run = ops.start('w1', 'a', commit, 'commit')!;
    expect(ops.start('w1', 'a', { op: 'fetch' }, 'top')).toBeNull();
    expect(ops.start('w1', 'b', { op: 'fetch' }, 'top')).not.toBeNull();
    await settle();
    expect([api.operations.map((o) => o.repo), ops.current('w1', 'a')]).toEqual([['a', 'b'], run]);
    release();
    await until(() => expect(ops.current('w1', 'a')).toBeNull());
    expect(run.outcome()).toEqual({ ok: true, message: 'Fatto' });
  });

  it('resta occupata finché lo stato nuovo non è stato letto: nessuno agisce su ciò che si vedeva prima', async () => {
    api.effect = () => api.statusBy.set('w1', [status('a', { head: 'f'.repeat(40) })]);
    const reading = api.hold('status:w1:a');
    const run = ops.start('w1', 'a', commit, 'commit')!;
    await until(() => expect(run.outcome()).not.toBeNull());
    expect(ops.current('w1', 'a')).toBe(run);
    reading();
    await until(() => expect(ops.current('w1', 'a')).toBeNull());
    expect(TestBed.inject(Store).status().get('a')!.head).toBe('f'.repeat(40));
  });

  it('uno stage riuscito non ha nulla da mostrare, nemmeno mentre si rilegge lo stato: un avviso di un istante sposterebbe i blocchi sotto il puntatore', async () => {
    const stage: Operation = { op: 'stage', paths: ['x'] };
    const reading = api.hold('status:w1:a');
    const run = ops.start('w1', 'a', stage, 'files')!;
    await until(() => expect(run.ended()).toBe(true));
    expect([run.busy(), run.shown()]).toEqual([true, false]);
    reading();
    await until(() => expect(run.busy()).toBe(false));
    api.ends.set('stage', { ok: true, message: 'File messo in stage, 1 no', check: true });
    const partly = ops.start('w1', 'a', stage, 'files')!;
    await until(() => expect(partly.shown()).toBe(true));
    api.ends.set('stage', { ok: false, code: 'locked', message: 'Occupato' });
    const refused = ops.start('w1', 'a', stage, 'files')!;
    await until(() => expect(refused.shown()).toBe(true));
    const push = ops.start('w1', 'b', { op: 'fetch' }, 'top')!;
    await until(() => expect([push.ended(), push.shown()]).toEqual([true, true]));
  });

  it('la bozza si toglie solo se il commit è riuscito, anche se la tab non si vede più', async () => {
    const drafts = TestBed.inject(Drafts);
    drafts.write('a', { text: 'feat: uno' });
    api.ends.set('commit', { ok: false, code: 'failed', message: 'Il commit non è riuscito' });
    let run = ops.start('w1', 'a', commit, 'commit')!;
    await until(() => expect(run.busy()).toBe(false));
    expect(drafts.of('a').text).toBe('feat: uno');
    api.ends.clear();
    run = ops.start('w1', 'a', commit, 'commit')!;
    await until(() => expect(run.busy()).toBe(false));
    expect(drafts.of('a').text).toBe('');
  });

  it('se il server la rifiuta non è partito nulla, e lo si sa', async () => {
    api.errors.set('op:commit', new ApiError('Scrivi il messaggio del commit', 400, 'invalid'));
    const run = ops.start('w1', 'a', commit, 'commit')!;
    await until(() => expect(run.busy()).toBe(false));
    expect(run.outcome()).toEqual({ ok: false, code: 'invalid', message: 'Scrivi il messaggio del commit' });
  });

  it('se la risposta si interrompe resta in corso finché il server non ne dice l\'esito vero', async () => {
    api.cutRun = true;
    api.ends.set('push', { ok: false, code: 'rejected', message: 'Rifiutato', output: 'remote: no' });
    const release = api.hold('end:push');
    const run = ops.start('w1', 'a', { op: 'push', ref: 'refs/heads/x', sha: 'a'.repeat(40) }, 'top')!;
    await settle();
    expect([run.busy(), run.outcome(), run.lost()]).toEqual([true, null, true]);
    release();
    await until(() => expect(run.busy()).toBe(false));
    expect([run.outcome(), run.output()]).toEqual([{ ok: false, code: 'rejected', message: 'Rifiutato' }, 'remote: no']);
  });

  it('se il server non ne sa più nulla l\'esito è ignoto: né riuscito né fallito', async () => {
    api.cutRun = true;
    api.hold('end:push');
    const run = ops.start('w1', 'a', { op: 'push', ref: 'refs/heads/x', sha: 'a'.repeat(40) }, 'top')!;
    await settle();
    api.jobList = [];
    await until(() => expect(run.busy()).toBe(false));
    expect(run.outcome()).toBeNull();
  });

  it('un elenco chiesto al server prima che cominciasse non dice nulla di lei: resta in corso', async () => {
    const late = Promise.withResolvers<[]>();
    vi.spyOn(api, 'jobs').mockImplementationOnce(() => late.promise);
    await load();
    api.cutRun = true;
    const release = api.hold('end:push');
    const run = ops.start('w1', 'a', { op: 'push', ref: 'refs/heads/x', sha: 'a'.repeat(40) }, 'top')!;
    await settle();
    late.resolve([]);
    await settle();
    expect([run.lost(), run.busy(), run.ended()]).toEqual([true, true, false]);
    release();
    await until(() => expect(run.outcome()).toMatchObject({ ok: true }));
  });

  it('un workspace eliminato con un\'operazione in corso non nasconde come finiscono quelle degli altri', async () => {
    api.add(workspace('w2'), [repo('c')]);
    api.cutRun = true;
    api.errors.set('jobs:w2', new ApiError('Workspace sconosciuto', 404));
    const release = api.hold('end:commit');
    const gone = ops.start('w2', 'c', commit, 'commit')!;
    const run = ops.start('w1', 'a', commit, 'commit')!;
    await settle();
    expect([gone.lost(), run.lost()]).toEqual([true, true]);
    release();
    await until(() => expect([run.busy(), run.outcome()]).toEqual([false, { ok: true, message: 'Fatto' }]));
    expect(gone.outcome()).toBeNull();
  });

  it('se la connessione cade prima di sapere se è partita, l\'esito è ignoto', async () => {
    api.errors.set('op:push', new ApiError('GitWorkspaces non risponde', 0));
    const run = ops.start('w1', 'a', { op: 'push', ref: 'refs/heads/x', sha: 'a'.repeat(40) }, 'top')!;
    await until(() => expect(run.busy()).toBe(false));
    expect([run.outcome(), run.job()]).toEqual([null, null]);
  });

  it('ricaricando la pagina un commit in corso si ritrova, con il suo output, e alla fine la sua bozza se ne va', async () => {
    TestBed.inject(Drafts).write('a', { text: 'feat: uno' });
    api.ends.set('commit', { output: 'controllo\n' });
    const release = api.hold('end:commit');
    ops.start('w1', 'a', commit, 'commit');
    await settle();
    window.dispatchEvent(new Event('pagehide'));
    await load();
    await TestBed.inject(Drafts).refresh();
    const run = ops.current('w1', 'a')!;
    expect([run.kind, run.place, run.output(), TestBed.inject(Drafts).of('a').text]).toEqual(['commit', 'commit', 'controllo\n', 'feat: uno']);
    expect(ops.start('w1', 'a', { op: 'fetch' }, 'top')).toBeNull();
    release();
    await until(() => expect(run.busy()).toBe(false));
    expect([run.outcome()?.ok, TestBed.inject(Drafts).of('a').text]).toEqual([true, '']);
  });

  it('un errore arrivato mentre la pagina si ricaricava si vede; uno già chiuso non torna', async () => {
    api.ends.set('commit', { ok: false, code: 'failed', message: 'No' });
    ops.start('w1', 'a', commit, 'commit');
    await settle();
    await load();
    const run = ops.at('w1', 'a', 'commit')!;
    expect(run.outcome()).toMatchObject({ ok: false, message: 'No' });
    ops.dismiss(run);
    await load();
    expect(ops.at('w1', 'a', 'commit')).toBeNull();
  });

  it('Interrompi chiama cancel con il job giusto, anche se lo si chiede prima di conoscerlo', async () => {
    const started = api.hold('op:commit');
    api.hold('end:commit');
    const cancel = vi.spyOn(api, 'cancel');
    const run = ops.start('w1', 'a', commit, 'commit')!;
    ops.cancel(run);
    expect([cancel.mock.calls, run.cancelling()]).toEqual([[], true]);
    started();
    await until(() => expect(run.busy()).toBe(false));
    expect([cancel.mock.calls, run.outcome()?.code]).toEqual([[[run.job()]], 'cancelled']);
  });

  it('se non si riesce a interrompere si dice, e l\'operazione continua', async () => {
    api.hold('end:commit');
    api.errors.set('cancel', new ApiError('GitWorkspaces non risponde', 0));
    const run = ops.start('w1', 'a', commit, 'commit')!;
    await settle();
    ops.cancel(run);
    await settle();
    expect([run.problem(), run.cancelling(), run.busy()]).toEqual([expect.stringContaining('Non è stato possibile'), false, true]);
  });

  it('il successo di un\'operazione sull\'indice non lascia tracce; l\'errore sì, e non copre quello di un commit', async () => {
    api.ends.set('commit', { ok: false, code: 'failed', message: 'No' });
    const failed = ops.start('w1', 'a', commit, 'commit')!;
    await until(() => expect(failed.busy()).toBe(false));
    const staged = ops.start('w1', 'a', { op: 'stage', paths: ['x'] }, 'files')!;
    await until(() => expect(staged.busy()).toBe(false));
    expect([ops.at('w1', 'a', 'files'), ops.at('w1', 'a', 'commit')]).toEqual([null, failed]);
  });

  describe('molte operazioni lunghe insieme', () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    beforeEach(async () => {
      api.list = [];
      api.add(workspace('w1'), names.map((n) => repo(n)));
      api.ends.set('commit', { output: 'controllo\n' });
      await load();
    });

    it('resta aperta una risposta sola, quella della tab che si vede; le altre si seguono senza perdere output ed esito', async () => {
      const store = TestBed.inject(Store);
      store.openRepos(names);
      const release = api.hold('end:commit');
      const runs = names.map((name) => ops.start('w1', name, commit, 'commit')!);
      await until(() => expect(runs.every((run) => run.job() !== null)).toBe(true));
      await until(() => expect(api.open).toBe(1));
      // Quella a cui si è tolta la risposta non sembra interrotta: è in corso, con ciò che ha scritto.
      store.activate('h');
      await until(() => expect(runs.map((run) => [run.ended(), run.output()])).toEqual(names.map(() => [false, 'controllo\n'])));
      release();
      await until(() => expect(runs.map((run) => run.outcome())).toEqual(names.map(() => ({ ok: true, message: 'Fatto' }))));
      expect(api.open).toBe(0);
    });

    it('aprendo la tab di una che non ha più la risposta aperta, il suo output si legge subito', async () => {
      const store = TestBed.inject(Store);
      store.openRepos(['a', 'b']);
      api.hold('end:commit');
      const run = ops.start('w1', 'a', commit, 'commit')!;
      await settle();
      store.activate('b');
      ops.start('w1', 'b', commit, 'commit');
      await until(() => expect(api.open).toBe(1));
      await settle();
      api.jobList.find((j) => j.repos[0] === 'a')!.output = 'controllo\naltri controlli\n';
      const before = Date.now();
      store.activate('a');
      await until(() => expect(run.output()).toContain('altri controlli'));
      expect(Date.now() - before).toBeLessThan(1_000);
    });

    it('uno stage non perde mai la risposta: dura poco, e il server non ne ricorda l\'esito', async () => {
      const stage = api.hold('end:stage');
      const run = ops.start('w1', 'a', { op: 'stage', paths: ['x'] }, 'files')!;
      await settle();
      api.hold('end:commit');
      for (const name of ['b', 'c', 'd']) ops.start('w1', name, commit, 'commit');
      await settle();
      stage();
      await until(() => expect(run.outcome()).toEqual({ ok: true, message: 'Fatto' }));
    });
  });
});

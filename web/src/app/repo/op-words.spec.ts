import type { Operation, Outcome } from '../../../../shared/api';
import { describeRun, runningText } from './op-words';

const push: Operation = { op: 'push', ref: 'refs/heads/feature/x', sha: 'a', destination: 'origin/feature/x' };
const commit: Operation = { op: 'commit', message: 'x', amend: false };
const say = (operation: Operation, outcome: Outcome | null, output = '', job: string | null = 'j') => describeRun({ operation, kind: operation.op, job }, outcome, output);
const no = (code: Outcome['code'], message = 'Messaggio'): Outcome => ({ ok: false, code, message });

describe('che cosa si dice di un\'operazione finita', () => {
  it('"locked" dice che un altro programma sta usando il repository, e si può riprovare', () => {
    expect(say({ op: 'fetch' }, no('locked'))).toMatchObject({ tone: 'bad', title: 'Un altro programma sta usando questo repository', retry: true });
    // Se qualcosa può essere cambiato, si legge.
    expect(say({ op: 'switch', ref: 'r' }, no('locked', 'Un altro processo git sta usando il repository. Il branch corrente potrebbe essere cambiato')).text).toContain('potrebbe essere cambiato');
  });

  it('un commit non si ripete dall\'avviso, che manda al pulsante; un blocco nemmeno', () => {
    for (const code of ['locked', 'auth', 'failed'] as const) {
      expect(say(commit, no(code))).toMatchObject({ retry: false, next: expect.stringMatching(/messaggio è ancora qui.*pulsante.*qui sotto/) });
    }
    expect(say({ op: 'hunk', path: 'a', staged: false, hunk: 0, digest: 'd' }, no('locked')).retry).toBe(false);
  });

  it('i file di cui parla un esito si elencano', () => {
    const files = ['a.ts', 'b.ts'];
    expect(say(commit, { ok: true, check: true, files, message: 'Commit creato: abc. Contiene anche 2 file che non avevi scelto: li ha aggiunti un hook' }, 'hook')).toMatchObject({ tone: 'doubt', title: 'Commit creato: abc', text: 'Contiene anche 2 file che non avevi scelto: li ha aggiunti un hook.', files, openOutput: false });
    const stage: Operation = { op: 'stage', paths: files };
    expect(say(stage, { ok: true, check: true, files, message: '3 file messi in stage, 2 no. Sono cambiati dopo che li hai visti: controllali e riprova' })).toMatchObject({ tone: 'doubt', title: '3 file messi in stage, 2 no', text: 'Sono cambiati dopo che li hai visti: controllali e riprova.', next: '', files });
    expect(say(stage, { ...no('stale', 'È cambiato dopo che l\'hai visto: controllalo e riprova'), files: ['a.ts'] })).toMatchObject({ title: 'File non messo in stage', text: 'È cambiato dopo che l\'hai visto: controllalo e riprova.', files: ['a.ts'], retry: false });
    expect(say({ op: 'unstage', paths: files }, { ...no('stale'), files }).title).toBe('File non tolti dallo stage');
  });

  it('"diverged" spiega che rebase e merge arriveranno in seguito', () => {
    const said = say({ op: 'pull' }, no('diverged', 'Il branch e origin/x sono divergenti'));
    expect([said.title, said.next]).toEqual([expect.stringContaining('divergent'), expect.stringMatching(/rebase e merge arriveranno/i)]);
  });

  it('un push annullato o interrotto non è né riuscito né fallito', () => {
    const said = say(push, { ok: false, code: 'cancelled', message: 'Push annullato, ma origin/x potrebbe averlo già ricevuto', check: true });
    expect(said).toMatchObject({ tone: 'doubt', title: 'Push: esito da controllare', text: expect.stringContaining('potrebbe averlo già ricevuto'), fetch: true });
    expect(say(push, { ok: false, code: 'failed', message: 'Si è interrotto', check: true })).toMatchObject({ tone: 'doubt', fetch: true });
  });

  it('se in stage è rimasto un testo non visto lo si dice, con i file, e non si propone un fetch', () => {
    const said = say({ op: 'stage', paths: ['a.ts'] }, { ok: false, code: 'stale', files: ['a.ts'], check: true, message: 'In stage c\'è un testo che non hai visto' });
    expect(said).toMatchObject({ tone: 'doubt', text: expect.stringContaining('un testo che non hai visto'), files: ['a.ts'], fetch: false });
    expect(said.title).not.toContain('non messo in stage');
  });

  it('di un esito ignoto si dice che non si sa, e che cosa controllare', () => {
    expect(say(push, null)).toMatchObject({ tone: 'doubt', title: 'Push: esito non noto', fetch: true });
    expect(say(commit, null)).toMatchObject({ tone: 'doubt', title: 'Commit: esito non noto', next: expect.stringContaining('ultimi commit'), retry: false });
    expect(say(push, null, '', null).text).toContain('prima di sapere se è partit');
  });

  it('un successo con una riserva non sembra un successo qualunque', () => {
    expect(say(commit, { ok: true, message: 'Commit creato: abc', check: true }, 'hook fallito')).toMatchObject({ tone: 'doubt', title: 'Commit creato: abc', openOutput: true });
    expect(say(commit, { ok: true, message: 'Commit creato: abc' })).toMatchObject({ tone: 'ok', title: 'Commit creato: abc' });
  });

  it('un commit rifiutato da un hook: l\'output si vede subito, e il messaggio non è perso', () => {
    expect(say(commit, no('failed', 'Il commit non è riuscito: leggi l\'output di git'), 'manca un test')).toMatchObject({ tone: 'bad', title: 'Commit non riuscito', openOutput: true, next: expect.stringContaining('messaggio') });
    // Senza output il motivo è solo nel messaggio: non si manda a leggere ciò che non c'è.
    expect(say(commit, no('failed', 'git ha superato il tempo massimo'))).toMatchObject({ title: 'Commit non riuscito', text: 'git ha superato il tempo massimo.', openOutput: false });
    expect(say(commit, no('cancelled', 'Operazione annullata'))).toMatchObject({ tone: 'doubt', title: 'Commit interrotto', text: expect.stringContaining('Non è stato creato nessun commit') });
  });

  it('un push rifiutato: prima la spiegazione del remoto', () => {
    const said = say(push, no('rejected', 'Il push su origin/x è stato rifiutato: leggi l\'output di git. origin/x contiene commit che qui mancano: fai fetch e integrali prima di riprovare'), 'Writing objects: 100%\nremote: Serve una revisione\n');
    expect(said).toMatchObject({ title: 'Push rifiutato', remote: 'Serve una revisione', openOutput: false, fetch: true, text: expect.not.stringContaining('leggi') });
    // Se il motivo è una regola del remoto, un fetch non serve a nulla.
    expect(say(push, no('rejected', 'Il push su origin/x è stato rifiutato')).fetch).toBe(false);
  });

  it('"dirty" elenca i file', () => {
    const output = 'error: Your local changes to the following files would be overwritten by checkout:\n\tsrc/a b.ts\n\tsrc/c.ts\nPlease commit your changes\nerror: The following untracked working tree files would be overwritten by checkout:\n\tnuovo.ts\nAborting\n';
    expect(say({ op: 'switch', ref: 'r' }, no('dirty', 'Questi file verrebbero sovrascritti: …'), output)).toMatchObject({ title: 'Il cambio di branch sovrascriverebbe 3 file modificati', files: ['src/a b.ts', 'src/c.ts', 'nuovo.ts'], text: '' });
    expect(say({ op: 'createBranch', name: 'x', from: 'r' }, no('dirty'), output).title).toBe('Passare al branch nuovo sovrascriverebbe 3 file modificati');
    // Senza l'elenco di git resta il messaggio del server.
    expect(say({ op: 'switch', ref: 'r' }, no('dirty', 'Questi file verrebbero sovrascritti: a'))).toMatchObject({ files: [], text: 'Questi file verrebbero sovrascritti: a.' });
  });

  it('mentre è in corso si dice che cosa, e verso dove', () => {
    expect(runningText({ operation: push, kind: 'push' })).toBe('Push su origin/feature/x');
    expect(runningText({ operation: { ...commit, amend: true }, kind: 'commit' })).toBe('Correzione dell’ultimo commit');
    expect(runningText({ operation: null, kind: 'commit' })).toBe('Commit');
  });
});

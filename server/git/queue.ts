// Un'operazione alla volta per ogni repository (e i suoi worktree): la chiave è la cartella comune di git.
const tails = new Map<string, Promise<void>>();

export function enqueue<T>(commonDir: string, work: () => Promise<T>): Promise<T> {
  const previous = tails.get(commonDir) ?? Promise.resolve();
  // Un'operazione fallita non blocca la successiva: la coda aspetta solo che la precedente finisca.
  const result = previous.then(work);
  const tail = result.then(() => {}, () => {});
  tails.set(commonDir, tail);
  void tail.then(() => { if (tails.get(commonDir) === tail) tails.delete(commonDir); });
  return result;
}

/**
 * Ciò che questa scheda ha avviato, per riconoscerlo dopo un ricaricamento. Sta nella memoria della scheda, che gli sopravvive e non si
 * divide con le altre finestre; se è piena o vietata si perde solo il ricordo.
 */
export class StartedJobs<T extends { job: string }> {
  constructor(private readonly key: string) {}

  read(): T[] {
    try {
      const saved: unknown = JSON.parse(sessionStorage.getItem(this.key) ?? '[]');
      return Array.isArray(saved) ? saved as T[] : [];
    } catch { return []; }
  }
  add(item: T): void { this.write([...this.read(), item]); }
  forget(job: string | null): void { this.write(this.read().filter((s) => s.job !== job)); }
  private write(list: T[]): void { try { sessionStorage.setItem(this.key, JSON.stringify(list)); } catch { /* piena o vietata */ } }
}

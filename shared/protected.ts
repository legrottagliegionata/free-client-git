/** I branch che si proteggono sempre, oltre a quello di integrazione: mai un push forzato, e un push diretto si conferma. */
export const PROTECTED_NAMES: ReadonlySet<string> = new Set(['develop', 'master', 'main']);

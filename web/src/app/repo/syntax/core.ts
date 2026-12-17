import Prism from 'prismjs/components/prism-core';

// I linguaggi si aggiungono all'oggetto globale.
(globalThis as { Prism?: unknown }).Prism = Prism;
export default Prism;

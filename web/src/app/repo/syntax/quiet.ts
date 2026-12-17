// Prism, appena caricato, colorerebbe da solo tutta la pagina: lo spegne trovando già questo oggetto, quindi va importato prima di lui.
(globalThis as { Prism?: unknown }).Prism = { manual: true, disableWorkerMessageHandler: true };

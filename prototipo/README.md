# Ramo (prototipo)

Mostra in una finestra del browser tutti i repository git di una cartella, con il loro stato e il grafo dei commit. È in **sola lettura**: non fa fetch e non modifica i repository.

Servono Node.js 20 o successivo e git 2.31 o successivo.

```
ramo ~/cartella-dei-repository
```

`ramo --help` elenca le opzioni. I commit da inviare e da ricevere si riferiscono all'ultimo fetch.

Il server ascolta solo su `127.0.0.1` e richiede un token, nuovo a ogni avvio e già incluso nell'indirizzo stampato nel terminale.

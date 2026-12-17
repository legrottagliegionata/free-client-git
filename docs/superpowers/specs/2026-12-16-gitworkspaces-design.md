# GitWorkspaces: client git per progetti multi-repository

**Stato:** approvato per la fase 1 · **Data:** 16 dicembre 2026 · **Dimensione:** progetto, in quattro fasi

## 1. Perché

Synergy2, Synergy3 e Galileo API sono tre prodotti, ma su disco sono 66 repository. Il lavoro quotidiano ne attraversa molti insieme.

| Workspace | Cartella | Repository | Worktree collegati |
|---|---|---|---|
| Synergy2 | `s2` | 22 | 0 |
| Synergy3 | `s3` | 35 | 14, di cui 2 fuori dalla cartella |
| Galileo API | `galileo` | 9 | 0 |

Un solo ticket tocca spesso più repository dello stesso workspace. Oggi, guardando i branch locali: S3-678 è in 11 repository, S3-412 in 8, S3-654 in 5, GAPI-2 in 3. Di solito il branch ha lo stesso nome ovunque, ma non sempre: per S3-678 ci sono `feature/S3-678-ai-skills` e `feature/S3-678-ai-skills-frontmatter`.

Oggi per rispondere a queste domande servono script dedicati, scritti apposta per Synergy3:
- In quali repository ho commit da inviare?
- Che cosa manca ancora su `develop`, e in quale ordine va portato?
- Dove ho lasciato modifiche a metà?

**L'unità di lavoro di GitWorkspaces è il workspace, non il repository.**

## 2. Obiettivi

1. Vedere in una schermata lo stato di tutti i repository di un workspace.
2. Passare da un workspace all'altro e da un repository all'altro con un clic, ritrovando tutto com'era.
3. Seguire un ticket attraverso tutti i repository che tocca.
4. Eseguire su più repository insieme le operazioni ripetitive: fetch, pull, push, creazione e cambio di branch.
5. Fare nel singolo repository il lavoro quotidiano: stage, commit, amend, push, poi rebase interattivo e stash.
6. Risolvere i conflitti dentro l'app, senza passare a un altro strumento. Per l'utente è un requisito fondamentale.
7. Arrivare ai colleghi con un comando, su macOS, Windows e Linux, e da lì in poi aprirsi con un doppio clic su un'icona.

### Come capiamo che funziona

- Aprire il workspace Synergy3 (35 repository e 14 worktree) mostra le prime righe entro 0,5 s e lo stato dei repository entro 2 s, sul Mac di riferimento. Il prototipo legge 109 cartelle in 1-2 s. I conteggi "non in develop" possono arrivare dopo: misurati su tutti i branch locali richiedono 0,5 s per Synergy3 e 4 s per Synergy2.
- Per sapere che cosa resta da inviare o da portare su `develop` per un ticket non serve aprire nessun singolo repository.
- Un collega con Node e git passa dal comando al primo workspace in meno di due minuti.

### Non obiettivi

Account, cloud, funzioni AI, gestione dei ticket, LFS, modifica dei submodule. Nessun editor di codice generico: si modifica il testo solo per risolvere un conflitto. Nessuna dipendenza dalle API di Bitbucket.

### Che cosa lo farebbe fallire

- Perdere lavoro non salvato, o eseguire su molti repository qualcosa che l'utente non ha visto prima.
- Disturbare altri strumenti (IntelliJ, terminale, agenti) che lavorano sugli stessi repository.
- Diventare lento o affollato come ciò che vuole sostituire.

## 3. Come si presenta

```
┌───────────────────────────────────────────────────────────────────────────┐
│ [ Synergy2  ↑2 ] [▌Synergy3  ↑5 ±9 ▐] [ Galileo API ] [ + ]    Aggiorna ⚙ │ macrotab: workspace
├───────────────────────────────────────────────────────────────────────────┤
│ Panoramica │ synergy3-core ↑1 × │ synergy3-jdbc ±4 × │ …                  │ tab: repository aperti
├───────────────────┬───────────────────────────────────────────────────────┤
│ Cerca…            │                                                       │
│ ★ synergy3-core   │   contenuto della tab attiva                          │
│ ★ synergy3-jdbc   │                                                       │
│   synergy3-iam    │                                                       │
│    └ worktree …   │                                                       │
└───────────────────┴───────────────────────────────────────────────────────┘
```

### Workspace (macrotab)

- Una macrotab per workspace, con il numero di repository che hanno commit da inviare su un branch qualsiasi (↑) e modifiche non ancora in un commit (±).
- Se le macrotab non entrano in larghezza, quelle in eccesso finiscono in un menù a tendina in fondo alla riga. Con tre workspace si vedono sempre tutte.
- Ogni workspace ricorda le proprie tab aperte, la tab attiva, i filtri e il branch scelto nel grafo, anche dopo il riavvio.
- Le macrotab si riordinano trascinandole.

### Barra laterale

Tutti i repository del workspace attivo, con ricerca, filtri e preferiti in alto. I worktree stanno sotto il loro repository, anche se si trovano in un'altra cartella: l'elenco viene da `git worktree list`, non dalla ricerca su disco. Se due repository hanno lo stesso nome (`portal` e `smi/portal` in Synergy2) si mostra anche la cartella. La barra si può chiudere.

### Tab Panoramica

È fissa, sempre la prima, e ha due viste.

**Per repository:** una riga ciascuno, con branch corrente, modifiche, ↑ e ↓, commit non ancora nel branch di integrazione, stash, operazioni in sospeso e ultimo fetch. ↑ e ↓ riguardano il branch corrente; se anche altri branch locali hanno commit da inviare, la riga dice quanti. Le righe si selezionano per le azioni di gruppo.

**Per ticket:** i branch locali raggruppati per codice del ticket.

```
S3-704  cache-in-transazione                         2 repository
   synergy3-utils   feature/S3-704-…   inviato        3 non in develop
   synergy3-jdbc    feature/S3-704-…   ↑1 da inviare  5 non in develop   2 dietro
S3-654  gestione-validazioni                         5 repository
   …
```

In questo documento `develop` indica il branch di integrazione del repository; l'interfaccia mostra sempre il nome vero. Ogni branch ha uno solo di questi stati, il primo che vale:

| Stato | Significato |
|---|---|
| nuovo | mai inviato e senza commit propri |
| mai inviato | ha commit propri e non segue alcun branch remoto |
| divergente ↑N ↓M | ha commit che il remoto non ha, e viceversa |
| ↑N da inviare | ha commit che il suo branch remoto non ha |
| ↓M da ricevere | il remoto ha commit che il branch non ha |
| concluso | tutti i suoi commit sono in `develop`, anche se con hash diverso; oppure segnato così dall'utente |
| da controllare | il branch remoto è stato eliminato, ma alcuni commit non risultano in `develop` |
| inviato | allineato al remoto, con commit non ancora in `develop` |

"Concluso" e "da controllare" contano molto: oggi 119 branch locali su 248 hanno il remoto eliminato; 82 sono conclusi e 37 da controllare. Di questi 37, per 9 si trova in `develop` un commit con lo stesso nome di branch o gli stessi messaggi, quindi sono probabilmente arrivati in altra forma: in quel caso la riga mostra il commit trovato, per decidere in fretta. Degli altri 28 non c'è traccia. Un ticket con soli branch conclusi finisce in fondo, chiuso.

- Per i ticket che l'utente ha in locale si mostrano anche i repository in cui il branch esiste **solo sul remoto**, segnati come tali. Altrimenti l'elenco sembrerebbe completo senza esserlo. I ticket presenti solo sul remoto, cioè di altri, non compaiono.
- Il codice si ricava dal nome del branch con un'espressione configurabile per workspace (predefinita `[A-Z][A-Z0-9]+-\d+`). I branch senza codice stanno in un gruppo a parte; i branch di integrazione non compaiono.
- Se un ticket contiene branch con nomi diversi, al suo interno si raggruppano per nome. Serve per i ticket "contenitore" come S3-650 e S3-161, i cui branch non hanno molto in comune. Le azioni si lanciano sul ticket intero o su un solo gruppo.
- Dentro un ticket i repository seguono l'**ordine del workspace**, definito a mano trascinandoli nelle impostazioni. Serve a rispettare l'ordine di merge quando un repository dipende da un altro.
- Da un ticket si possono aprire tutti i suoi repository in tab, oppure lanciare un'azione di gruppo solo su quelli.

### Tab di un repository

Tre aree: **grafo** (come nel prototipo, con scelta del branch), **modifiche** (file non in stage, file in stage, diff, messaggio di commit) e **dettagli** del commit selezionato. In alto branch corrente, branch seguito e i pulsanti fetch, pull e push. Un worktree si apre come una tab propria, riconoscibile dal nome del branch.

Aprire un repository già aperto porta alla sua tab. Le tab si chiudono, si riordinano e si cambiano da tastiera. Le scorciatoie sono quelle abituali (Cmd/Ctrl+W, Cmd/Ctrl+1…9), con un'alternativa in Option/Alt.

## 4. Definizione di un workspace

Un workspace ha: nome, una o più cartelle radice, repository esclusi, ordine, preferiti, espressione del ticket e branch di integrazione.

- **Scoperta automatica:** i repository si cercano nelle cartelle radice, quindi un nuovo clone compare da solo, in fondo all'ordine. Si può escluderne uno o aggiungerne uno che sta altrove. Lo stesso repository può stare in più workspace.
- **Eliminazione:** dalle impostazioni, con una conferma. Si perdono le impostazioni e le tab di quel workspace; i repository non si toccano.
- **Prima apertura:** si indica una cartella che contiene i progetti e GitWorkspaces propone un workspace per ogni sottocartella con almeno due repository. L'utente conferma, rinomina o scarta.
- **Branch di integrazione:** per ogni repository vale, nell'ordine, quello scelto a mano, `origin/develop` se esiste, il predefinito del remoto (`origin/HEAD`), altrimenti nessuno. La regola dà il risultato giusto sui repository attuali: in sette il remoto indica `master` come predefinito pur avendo un `develop`, mentre `mes`, `synergy-shared-library` e 5 repository di Galileo API hanno solo `master`. La scelta manuale resta per le eccezioni.
- **Condivisione (fase 4):** un workspace si esporta in un file JSON con nome, ordine, espressione del ticket, branch di integrazione e, per ogni repository, indirizzo del remoto e percorso relativo. Non contiene percorsi assoluti né credenziali (un eventuale utente o token nell'URL viene tolto). Un collega lo importa, sceglie la propria cartella e GitWorkspaces propone di clonare i repository mancanti.

La configurazione sta nella cartella standard dell'utente per ogni sistema operativo, mai dentro i repository.

## 5. Azioni

### Su più repository

Valgono per le righe selezionate, per un ticket o per tutto il workspace.

| Azione | Regola |
|---|---|
| Fetch | con `--prune` |
| Pull | solo fast-forward; salta chi ha branch divergenti, e lo dice |
| Push | mai forzato. Da una riga invia il branch corrente, da un ticket i suoi branch, dal workspace tutti quelli con commit da inviare |
| Nuovo branch | stesso nome nei repository scelti, a partire dal rispettivo branch di integrazione remoto, e ci si sposta |
| Cambia branch | per ticket: passa al branch di quel ticket, creandolo se è solo sul remoto; se ce n'è più d'uno, si sceglie |

Regole dell'anteprima:
- **Push:** i branch mai inviati, quelli da controllare e i push diretti sul branch di integrazione si vedono, ma **non sono selezionati**. Li si aggiunge a mano. Così non si pubblica un branch messo da parte e non si ricrea sul remoto uno già eliminato.
- **Nuovo branch e cambia branch:** i repository con modifiche in corso o un'operazione in sospeso vengono saltati. I worktree collegati non si toccano mai; se il branch richiesto è già aperto in un worktree, si propone di aprire quella tab.
- **Fetch:** una volta sola per repository, perché i worktree condividono i riferimenti.

**Flusso uguale per tutte, tranne il fetch:** prima un'anteprima riga per riga (che cosa accadrà, chi viene saltato e perché), poi una conferma, poi l'esito per ciascun repository man mano che arriva. Un errore in un repository non ferma gli altri e non annulla quelli riusciti. Si può riprovare solo su quelli falliti.

Non esistono versioni di gruppo di commit, amend, rebase, reset, eliminazioni e push forzato.

### Sul singolo repository

- Stage e unstage di file e di singoli blocchi, commit, amend, fetch, push.
- Pull solo fast-forward. Se il branch è divergente, GitWorkspaces lo dice e propone rebase o merge sul branch remoto.
- **Aggiorna da develop**, per i branch rimasti indietro, con due scelte alla pari: rebase o merge. GitWorkspaces propone l'ultima usata in quel workspace, senza un predefinito imposto, perché nei reflog ci sono entrambe in misura simile (Synergy3: 60 rebase e 51 merge; Synergy2: 10 e 11).
- **Con modifiche in corso** (oggi 17 repository su 66): cambio di branch e pull le portano con sé se git lo consente, altrimenti si fermano ed elencano i file coinvolti. Rebase e merge chiedono se metterle da parte e rimetterle alla fine (`--autostash`); se rimetterle crea conflitti, restano salvate in uno stash e GitWorkspaces lo dice.
- Creare, cambiare, rinominare ed eliminare branch. L'eliminazione di un branch con commit presenti solo lì chiede conferma e mostra quali.
- Rebase interattivo con riordino, squash, fixup, reword ed eliminazione. Continua, salta e annulla sono sempre visibili quando un rebase, merge o cherry-pick è in sospeso.
- Stash: crea con nome, anche con file non tracciati, applica, estrai, elimina.
- Cherry-pick, revert, reset. Creare un tag e inviarlo.

**Push dopo una riscrittura.** Amend e rebase sono l'abitudine qui (442 amend e 157 rebase conclusi in 90 giorni, su tutti i repository e con qualunque strumento), quindi il push forzato serve. Si fa solo dal singolo repository, dopo aver mostrato i commit che verranno sostituiti sul remoto. Usa `--force-with-lease` legato esattamente al commit remoto mostrato: se nel frattempo è cambiato, il push viene rifiutato. Con un commit esplicito git ignora `--force-if-includes`, quindi è GitWorkspaces a verificare che quel commit fosse già stato integrato in locale, e ad avvisare se non lo era. È bloccato sul branch di integrazione e sempre su `develop`, `master` e `main`.

**Rete di sicurezza.** Prima di amend, rebase e reset si registra la posizione di partenza, e "Annulla ultima operazione" la ripristina se nel frattempo nessun altro ha mosso il branch. Scartare modifiche e fare un reset `--hard` non sono annullabili da git: prima di entrambi GitWorkspaces salva una copia delle modifiche, file non tracciati compresi se coinvolti, recuperabile per 30 giorni.

### Risoluzione dei conflitti

Quando un'operazione si ferma per un conflitto, la tab del repository mostra la vista conflitti. Vale anche se l'operazione è partita da un altro strumento.

```
Rebase di feature/S3-704-… su develop · commit 3 di 5        [Annulla] [Salta] [Continua]
┌ File ──────────────┬ develop ──────────────┬ S3-704 (il tuo commit) ┐
│ ✓ CacheOptions.java│   ttl = 30;        [→]│ [←]   ttl = 60;        │
│ ● CacheManager.java├ Risultato ────────────┴────────────────────────┤
│ ● build.gradle     │   ttl = 60;                                    │
│                    │                    1 di 4 ‹ ›  [Segna risolto] │
└────────────────────┴────────────────────────────────────────────────┘
```

- **Tre riquadri:** le due versioni affiancate e sotto il risultato, modificabile a mano. La versione di partenza comune si può mostrare. Le parti senza conflitto sono già unite.
- **Per ogni blocco:** prendi una versione, l'altra o entrambe nell'ordine scelto. Ogni scelta si può annullare, e si passa da un blocco al successivo da tastiera. Per l'intero file si può prendere tutta una versione.
- **Nomi veri, non "ours" e "theirs":** durante un rebase git li scambia rispetto a un merge, ed è una causa tipica di errori. GitWorkspaces mostra sempre il nome del branch o del commit.
- **Conflitti che non sono di testo** (file modificato da una parte ed eliminato dall'altra, rinominato in due modi, binario): si sceglie quale versione tenere, oppure si elimina il file.
- **Segna risolto** si attiva quando non restano blocchi aperti. Se il testo contiene ancora marcatori di conflitto, GitWorkspaces avvisa.
- **Continua** si attiva quando tutti i file sono risolti. In un rebase può comparire un nuovo conflitto al commit successivo: la vista riparte da quello e mostra a che punto si è.
- **Annulla** riporta a prima dell'operazione. Se ci sono file già risolti, chiede conferma, perché quel lavoro andrebbe perso.
- **Più repository:** la panoramica mostra quali sono in conflitto, e il filtro "In sospeso" li raccoglie. Ognuno si risolve nella propria tab.
- Lo strumento esterno configurato in `merge.tool` resta disponibile come alternativa.

**Non perdere lavoro.** Le scelte in corso si salvano man mano fuori dal repository e si ritrovano dopo un riavvio. Il file nel repository si scrive solo con "Segna risolto", e se nel frattempo un altro strumento lo ha modificato, GitWorkspaces si ferma e lo mostra invece di sovrascriverlo. Codifica e fine riga restano quelle del file.

## 6. Approcci considerati

| Approccio | A favore | Contro |
|---|---|---|
| **Webapp con server locale (scelto)** | Usa il git dell'utente, con firma, hook e credenziali; si distribuisce via npm senza installer firmati per ogni sistema | Il server deve essere in esecuzione; il server va protetto; più memoria di Tauri |
| App desktop Electron | Vera app con icona, menu e scorciatoie proprie; riusa il server Node così com'è; nessuna porta locale da proteggere | Porta con sé un intero Chromium, su disco e in memoria, da tenere aggiornato; una build per ogni sistema, da firmare se distribuita come installer |
| App desktop Tauri | Vera app, con meno memoria occupata | Rust, una build e una firma per ogni sistema operativo |
| Webapp tutta nel browser con git in WebAssembly | Nessun server | Niente SSH, hook, firma e credenziali; accesso limitato ai file |
| Estensione di VS Code, oppure lazygit con una vista aggiuntiva | Poco codice | La vista a workspace resterebbe dentro un pannello o un terminale |

**Prestazioni di webapp e Tauri a confronto.** Il tempo lo spende git, non il programma che lo avvia. Leggere lo stato di 109 cartelle richiede circa 0,96 s da Node e 0,93 s avviando git direttamente, quindi con Rust si guadagnerebbe al massimo il 3-4%. L'interfaccia in entrambi i casi è disegnata da un motore web. Tauri avrebbe un vantaggio reale sulla memoria (il server del prototipo occupa circa 130 MB). Sulla velocità lo avrebbe solo leggendo i repository con una libreria al posto di git, con il rischio di risultati diversi dal git dell'utente. L'interfaccia comunica con il server solo tramite API, quindi un passaggio futuro a un'app desktop non la tocca. Restano tre strade, con costi diversi:
- *Electron:* poco lavoro, perché il server Node gira al suo interno. È la via più semplice se servisse una vera app desktop, al prezzo di un Chromium in più.
- *Tauri che avvia il server Node esistente:* poco lavoro, ma la memoria di Node resta, e servono build e firme per ogni sistema.
- *Server riscritto in Rust:* è l'unico modo di ottenere il vantaggio sulla memoria. Va rifatta tutta la parte che parla con git, conflitti compresi. Per contenere il costo, i test di integrazione interrogano il server solo tramite le API, così valgono anche per una versione in Rust.

GitKraken non è stato decompilato, perché la sua licenza lo vieta. GitWorkspaces si basa solo su git e sul nostro modo di lavorare, con nome, grafica e codice propri.

Per la navigazione, l'utente ha indicato macrotab o menù a tendina. Sono scelte le macrotab, perché mostrano lo stato degli altri workspace senza aprirli; il menù resta per quelle in eccesso.

## 7. Com'è fatto

```
Angular nel browser  ⇄  server Node su 127.0.0.1  ⇄  git dell'utente  ⇄  repository
```

**Pacchetto.** Un solo pacchetto npm, TypeScript, con l'interfaccia Angular già compilata al suo interno. Nessuna dipendenza a runtime, così `npx` scarica un solo archivio piccolo. Servono Node 22+ (Node 20 non è più supportato da aprile 2026) e git 2.36+, la prima versione con `--remerge-diff`, che serve a capire se un merge porta contenuto proprio.

**Avvio da icona.** Dopo l'installazione (`npm install -g` del file del pacchetto), il comando `gitworkspaces icon` crea un'icona per l'utente: un'app in `~/Applications` su macOS, un collegamento nel menu Start su Windows, una voce di menu su Linux. Si crea sul computer di chi la usa, quindi non serve distribuire un installer firmato.
- Il doppio clic avvia il server se è spento e apre GitWorkspaces in una finestra propria, senza barra degli indirizzi, con Edge o Chrome; se mancano, in una scheda del browser predefinito. Se GitWorkspaces è già attivo apre solo la finestra.
- Il server si spegne da solo qualche minuto dopo la chiusura dell'ultima finestra, mai durante un'operazione.
- Un programma aperto da un'icona non riceve il `PATH` del terminale. GitWorkspaces lo recupera dalla shell dell'utente, altrimenti gli hook che usano `node` o `pnpm` fallirebbero.
- Nella finestra propria Cmd+W, Cmd+T e Cmd+1…9 arrivano a GitWorkspaces, quindi chiudono la tab e cambiano workspace come in un'app desktop (provato con Edge su macOS). In una normale scheda del browser valgono le alternative con Option/Alt.
- Se l'avvio non riesce, l'errore si vede in una finestra, non in un terminale che non c'è.

**Server**, diviso in parti indipendenti:
- *esecutore git*: l'unico punto che avvia git; argomenti in un array e mai una shell, massimo 8 processi insieme, timeout; rimuove solo le variabili ereditate che cambierebbero repository (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` e simili) e conserva quelle per SSH e credenziali;
- *lettori*: stato, riferimenti, log, diff, ticket. Non devono scrivere nulla: usano `GIT_OPTIONAL_LOCKS=0` e, per `git diff`, anche `diff.autoRefreshIndex=false`, perché la sola variabile non basta. Un test lo verifica sull'index. Rifare un merge per confrontarlo crea oggetti: finiscono in una cartella temporanea tra i dati di GitWorkspaces, mai nel repository;
- *operazioni*: le scritture, in coda una alla volta per repository. I worktree dello stesso repository condividono la coda;
- *conflitti*: legge da git le tre versioni di ogni file, calcola i blocchi con `git merge-file` e scrive il risultato;
- *workspace*: configurazione, scoperta, ordine;
- *osservatore*: segue le cartelle git dei workspace aperti (`HEAD`, index, operazioni in sospeso, configurazione), l'elenco dei worktree e i riferimenti, stash e tag compresi. Dice che cosa è cambiato, così si rilegge solo quello. Si rilegge anche quando la finestra torna in primo piano; i ticket solo se l'ultima lettura completa ha più di un minuto. Le modifiche ai file si rilevano in quel momento o a intervalli, senza osservare tutti gli alberi di lavoro.

**Editor dei conflitti.** Si usa una libreria già pronta e compilata dentro il pacchetto (proposta: CodeMirror, licenza MIT, molto più leggera di Monaco), con colorazione della sintassi per i linguaggi dei vostri progetti. Si carica solo quando serve.

**Se esiste già un `index.lock`,** l'operazione si ferma e lo dice. GitWorkspaces non elimina mai lock altrui.

**Programmi avviati da git.** Nelle scritture restano attivi hook, firma e credenziali dell'utente: 38 repository su 66 hanno hook e i commit sono firmati con GPG. Il server non ha un terminale, quindi una passphrase può essere chiesta solo da una finestra di sistema (pinentry grafico, agente SSH, gestore di credenziali). Se manca, l'operazione fallisce con un messaggio che spiega che cosa configurare, e non resta appesa. L'output degli hook si vede mentre scorre e l'operazione si può interrompere: git e gli hook ricevono lo stesso segnale di Ctrl+C e hanno fino a 10 secondi per finire, così chi ha messo da parte delle modifiche può rimetterle. Nelle letture si disattivano solo fsmonitor, diff esterni, textconv e verifica delle firme, per velocità ed effetti collaterali. I filtri restano attivi, altrimenti lo stato sarebbe sbagliato; oggi nessuno dei 66 repository ne ha. GitWorkspaces si fida dei repository nelle cartelle scelte dall'utente, come fa git da terminale.

**Fetch.** Parte quando lo chiede l'utente. Quello periodico esiste ma è spento, e si attiva per workspace: la rete aziendale o la VPN possono non esserci. Accanto a ↑ e ↓ si vede sempre a quando risale l'ultimo. Quello periodico non chiede mai credenziali, ma un agente SSH o un portachiavi esterno può aprire una propria finestra.

**"Non in develop"** conta i commit del branch assenti da quello di integrazione, riconoscendo anche quelli arrivati con un hash diverso ma contenuto identico (`git cherry`). Basta per rebase e merge commit, cioè quasi tutta la nostra storia. Dopo uno squash di più commit, o un rebase con conflitti, il branch risulta "da controllare" anche se è concluso: per questo lo stato non dice mai "da inviare". L'utente può segnarlo come concluso. I risultati si conservano per coppia di hash, così si ricalcola solo ciò che è cambiato.

## 8. Sicurezza

Un server locale che scrive nei repository è un bersaglio per qualunque pagina aperta nel browser.

- Ascolta solo su `127.0.0.1` e verifica `Host` e `Origin` a ogni richiesta.
- Ogni chiamata richiede un token in un'intestazione dedicata, mai in un cookie: i cookie di `localhost` sono condivisi tra tutte le porte. Nell'indirizzo di apertura c'è solo un codice monouso, valido 60 secondi, che il browser scambia con il token: gli argomenti di un programma sono visibili agli altri utenti del computer.
- Il token resta lo stesso tra un avvio e l'altro, in un file leggibile solo dall'utente, così l'app installata dal browser continua a funzionare. Si può rigenerare.
- Le scritture accettano solo POST con corpo JSON. Le operazioni sono un elenco chiuso: non esiste un comando git libero.
- Il browser indica i repository con un identificativo, mai con un percorso. Fanno eccezione le schermate che configurano le cartelle di un workspace.
- Nomi di branch, messaggi e autori vengono da altri: si mostrano solo come testo, con una Content Security Policy restrittiva.

## 9. Fasi

Ogni fase è utilizzabile da sola e ha un proprio piano.

1. **Workspace e lavoro quotidiano.** Macrotab, tab, barra laterale, panoramica per repository e per ticket; stage, commit, amend, push anche forzato, pull fast-forward, fetch; creare e cambiare branch; fetch, pull e push di gruppo; avvio da icona su macOS. La usa solo l'autore.
2. **Integrazione e conflitti.** Risoluzione dei conflitti in app, aggiorna da `develop`, pull divergente, con continua, salta e annulla. Viene subito dopo perché in fase 1 nessuna operazione di GitWorkspaces può creare conflitti; quelli nati altrove si vedono e si aprono con lo strumento esterno.
3. **Riscrittura della storia.** Rebase interattivo, stash, annulla, scarta, cherry-pick, revert, reset, tag; nuovo branch e cambio branch di gruppo; rinomina ed eliminazione dei branch. I loro conflitti usano la vista della fase 2.
4. **Colleghi.** Esportazione e importazione dei workspace con clonazione dei mancanti; avvio da icona su Windows e Linux; link "apri pull request" nella pagina di Bitbucket; guida; pubblicazione.

In fase 1 l'amend ha già la registrazione della posizione di partenza, recuperabile dal reflog; il pulsante "Annulla ultima operazione" arriva in fase 3.

**Prima della fase 4** servono tre decisioni esterne al codice: la verifica che il nome GitWorkspaces sia compatibile con le regole sull'uso del marchio Git, un parere legale sulla clausola di GitKraken relativa ai prodotti concorrenti, e l'assenso a pubblicare sul registry npm interno. Finché mancano, non si pubblica nulla.

## 10. Verifica

- Test di integrazione con git reale su repository temporanei, uno per ogni operazione, compresi i casi di errore: lock presente, branch divergente, branch aperto in un altro worktree, remoto eliminato, hook che fallisce, remoto irraggiungibile, conflitto.
- Test dei conflitti: stesso caso in merge e in rebase con i nomi delle versioni corretti, più conflitti in sequenza, modificato/eliminato, rinominato, binario, fine riga Windows, file cambiato da un altro strumento durante la risoluzione, riavvio a metà. Il contenuto finale si confronta byte per byte con quello atteso.
- Test delle regole di gruppo: anteprima, righe saltate, errore parziale, nuovo tentativo.
- Casi reali da riprodurre: branch e tag con lo stesso nome (`1.1.0` in `synergy-shared-library`), repository senza remoto (`containerDev`), worktree fuori dalla cartella, modifiche in corso. Verso git si usano sempre i nomi completi dei riferimenti.
- Test di sicurezza: token assente, origine e host estranei, argomenti che iniziano con `-`, repository sconosciuto.
- Esecuzione su macOS, Windows e Linux. Finora il prototipo è stato provato solo su macOS.
- **Nessun test e nessuna prova di scrittura sui repository di lavoro.** Le scritture si provano su copie finché la fase 1 non è approvata.

## 11. Lasciato a chi costruisce

Libreria di componenti Angular, formato interno delle API, struttura dei file, scorciatoie precise, colori e densità. Il prototipo in `prototipo/` è usa e getta: si possono riprendere le idee (corsie del grafo, letture sicure, controlli del server), ma il codice si riscrive con i test.

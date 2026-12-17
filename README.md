# GitWorkspaces

Client git per chi lavora su molti repository insieme. I repository si raccolgono in workspace: di ognuno si vedono branch, modifiche, commit da inviare e da ricevere, e si passa da uno all'altro con un clic.

Gira tutto sul tuo computer: un piccolo server, raggiungibile solo da lì, usa il git che hai già, con i tuoi hook, la tua firma e le tue credenziali.

## Requisiti

- Node 22.22.3 o successivo
- git 2.36 o successivo
- Edge o Chrome per avere una finestra propria; altrimenti si apre nel browser predefinito

## Installazione

Si installa dal file del pacchetto, perché non è pubblicato in nessun registry:

```sh
npm install -g ./gitworkspaces-0.0.1.tgz
```

Per creare il file dal codice sorgente: `pnpm install` e poi `pnpm pack`.

## Avvio

Su macOS crea l'icona, una volta sola:

```sh
gitworkspaces icon
```

In `~/Applications` compare GitWorkspaces: si apre con un doppio clic e si spegne da solo qualche minuto dopo che hai chiuso l'ultima finestra. Ripeti il comando dopo un aggiornamento, o se hai spostato il programma.

Dopo un aggiornamento riapri GitWorkspaces: la versione nuova prende il posto di quella attiva. Se c'è un'operazione in corso la lascia finire, e l'aggiornamento vale dall'apertura successiva.

Dal terminale, su ogni sistema:

```sh
gitworkspaces                  # Ctrl+C per chiudere
gitworkspaces ~/progetti       # propone i workspace di quella cartella
gitworkspaces --help           # tutti i comandi
```

Se la finestra dice che la sessione non è più valida, riapri GitWorkspaces. Se pensi che qualcuno abbia letto il tuo token, cambialo con `gitworkspaces token --regenerate`.

## Dove sono i dati

I workspace, le tab aperte, le bozze dei messaggi di commit, il token e il registro degli avvii dall'icona (`server.log`) stanno in una sola cartella, mai dentro i repository:

| Sistema | Cartella |
|---|---|
| macOS | `~/Library/Application Support/GitWorkspaces` |
| Windows | `%APPDATA%\GitWorkspaces` |
| Linux | `~/.config/gitworkspaces` |

Le bozze si salvano come testo, mentre scrivi: ritrovi il messaggio anche dopo aver chiuso la finestra. Si tolgono quando fai il commit.

## Da sapere

**Fetch periodico.** È spento finché non lo attivi nelle impostazioni di un workspace. GitWorkspaces non chiede mai credenziali durante questi fetch, ma i programmi che le custodiscono sì: 1Password, il portachiavi o un altro agente SSH possono aprire una loro finestra anche mentre stai facendo altro. Se succede, autorizza GitWorkspaces in quel programma oppure spegni il fetch periodico.

**Interrompi.** Vale come Ctrl+C nel terminale: lo ricevono sia git sia gli hook. Alcuni hook, come lint-staged, mettono da parte le modifiche non in stage e le rimettono alla fine, quindi GitWorkspaces aspetta che finiscano, fino a 10 secondi. Con "Ferma subito" non aspetta: se poi manca qualche modifica, cercala con `git stash list`; lo strumento `pre-commit` invece le salva come patch in `~/.cache/pre-commit`. Su Windows l'interruzione è immediata.

**Eliminare un workspace.** Si fa dalle sue impostazioni. I repository non vengono toccati.

## Rimozione

```sh
gitworkspaces icon --remove
npm uninstall -g gitworkspaces
```

Poi elimina la cartella dei dati indicata sopra. I repository non vengono toccati.

# GitWorkspaces

Client git per chi lavora su molti repository insieme. I repository si raccolgono in workspace: di ognuno si vedono branch, modifiche, commit da inviare e da ricevere, e si passa da uno all'altro con un clic.

Gira tutto sul tuo computer: un piccolo server, raggiungibile solo da lì, usa il git che hai già, con i tuoi hook, la tua firma e le tue credenziali.

## Requisiti

- Node 22.22.3 o successivo
- git 2.35 o successivo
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

I workspace, le tab aperte, il token e il registro degli avvii dall'icona (`server.log`) stanno in una sola cartella, mai dentro i repository:

| Sistema | Cartella |
|---|---|
| macOS | `~/Library/Application Support/GitWorkspaces` |
| Windows | `%APPDATA%\GitWorkspaces` |
| Linux | `~/.config/gitworkspaces` |

## Rimozione

```sh
gitworkspaces icon --remove
npm uninstall -g gitworkspaces
```

Poi elimina la cartella dei dati indicata sopra. I repository non vengono toccati.

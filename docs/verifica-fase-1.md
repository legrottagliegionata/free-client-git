# Verifica della fase 1

Eseguita il 17 dicembre 2026 su un Mac con M4 Pro e 24 GB di memoria: macOS 27.2.1, git 2.54, Node 26.13, Chrome 159. Altri programmi e agenti erano al lavoro durante le misure (carico tra 5 e 12 su 12 core), quindi i tempi sono quelli di una giornata normale, non i migliori possibili.

## In breve

| Che cosa | Atteso | Risultato |
|---|---|---|
| Synergy3, prime righe con lo stato | 0,5 s | **0,53 s**, appena oltre; corretto dopo, vedi sotto |
| Synergy3, stato di tutti i repository | 2 s | 0,87 s |
| I repository veri non cambiano | nessuna differenza | nessuna differenza |
| Scritture su copie, confrontate con git | tutte corrette | tutte corrette |
| Test automatici, controllo dei tipi, build | tutto verde | 681 test del server e 532 dell'interfaccia, tutti superati |
| Temi, larghezze, sola tastiera | nessun problema | nessun problema |

## Tempi sui repository veri

Solo letture, attraverso il server, con la configurazione in una cartella temporanea. Si ripetono con `pnpm build` e poi `node scripts/measure.mjs <cartella>`. Ogni tempo è la mediana di 5 giri; ogni giro parte da un server nuovo, senza nulla di già calcolato. La cache dei file del sistema operativo invece era già calda. Il tempo con cui il browser disegna la pagina non è compreso. "Letture successive" è una seconda lettura completa con lo stesso server, quando i conteggi sono già salvati.

| | Synergy3 | Synergy2 | Galileo API |
|---|---|---|---|
| Repository e worktree | 35 e 15 | 22 e 0 | 9 e 0 |
| Elenco dei repository | 0,47 s | 0,27 s | 0,12 s |
| Prima riga con lo stato | 0,53 s | 0,42 s | 0,18 s |
| Stato di tutti | 0,87 s | 1,14 s | 0,23 s |
| Ticket, primo calcolo | 0,58 s | 3,10 s | 0,14 s |
| Ticket, letture successive | 0,30 s | 0,23 s | 0,10 s |
| Grafo del repository più grande | 0,05 s | 0,07 s | 0,06 s |

**Prime righe di Synergy3.** Nelle diverse prove la mediana è stata tra 0,53 e 0,65 s. Quasi tutto il tempo serve a comporre l'elenco, e circa 0,2 s vanno nel chiedere i worktree a un repository per volta. In una prova, chiedendoli insieme, la prima riga è arrivata in 0,35-0,45 s.

*Dopo la verifica* la modifica è stata fatta. Misurata su 35 repository finti con 14 worktree, la prima riga passa da 0,41 a 0,22 s e l'elenco da 0,37 a 0,18 s. Su Synergy3 la misura non è stata ripetuta.

**Ticket di Synergy2.** Il tempo va in due controlli, ripetuti per ognuno dei 180 branch: quali commit sono già nel branch di integrazione con un altro hash, e quali merge portano contenuto proprio. Il secondo avviava un processo per ogni merge di ogni branch: ora ne guarda più d'uno per volta, e ogni merge una volta sola. I processi scendono da 841 a 313 e il primo calcolo da circa 4 a circa 3 s. I risultati sono identici a prima nei tre workspace e in 8 storie casuali piene di merge. Con il Mac molto carico si sono visti ancora 6 s. Il calcolo si ripete, per un repository, quando si sposta il suo branch di integrazione.

**Processi git a ogni cambiamento**, con la panoramica aperta: da 5 a 7 se cambia solo l'indice, da 11 a 14 se cambiano i riferimenti. Sui repository veri gli eventi sono stati simulati, con le stesse richieste che farebbe la finestra. Su repository temporanei, con `git add` e commit veri in un repository con 3 worktree, i numeri sono gli stessi: 5 e 11. Sui repository veri il conteggio è uno solo, non una mediana.

## I repository veri non cambiano

Prima e dopo ogni gruppo di letture sono state calcolate le impronte di indice, HEAD, riferimenti, `packed-refs`, configurazione e stash, leggendo i file senza usare git: 2.303 file di 96 repository e 15 worktree. Tra la prima e l'ultima, in 33 minuti, non c'è nessuna differenza e non è rimasto nessun file temporaneo o di blocco.

Una precisazione: durante questa verifica, per controllare i merge, git creava per un istante una cartella temporanea dentro `.git/objects`. *Dopo la verifica* è stato corretto: quella cartella sta tra i dati di GitWorkspaces e si toglie subito, oppure al prossimo avvio se il server è stato chiuso di forza. Su un repository di prova, dopo ognuna delle letture, sotto `.git` non cambia la data di nessun file e di nessuna cartella.

## Scritture su copie

Tre repository veri copiati in una cartella temporanea, con un remoto locale ciascuno; git poteva usare solo il protocollo `file`, quindi nulla poteva raggiungere la rete. Tutto è stato fatto dall'interfaccia, in Chrome senza finestra, e poi controllato con git da terminale:

- stage di un blocco su due: l'indice contiene solo quello, byte per byte, e il file su disco è intatto;
- commit e push;
- correzione dell'ultimo commit: stesso genitore, stesso autore, entrambe le modifiche;
- push forzato: rifiutato quando un collega aveva inviato un commit dopo l'anteprima, riuscito dopo aver ricontrollato;
- push di gruppo con un remoto che rifiuta: gli altri due sono arrivati, il terzo è rimasto com'era, il motivo si legge, e "Riprova" lo invia quando il remoto accetta;
- nessun altro riferimento dei remoti è cambiato, e `git fsck` non trova errori.

Nelle copie non c'erano gli hook, la firma e le credenziali dell'utente: questi casi sono coperti solo dai test automatici.

## Aspetto e tastiera

Sui repository finti della demo, portati a 35: dieci schermate, ognuna in chiaro e in scuro, a 1440 e a 1000 di larghezza. Nessun testo sotto il contrasto 4,5:1, nessun comando fuori dalla finestra, nessuno scorrimento laterale della pagina, nessun errore nella console.

Con la sola tastiera: ricerca, apertura di un repository, stage di un file e di un blocco, commit, push, push di gruppo con anteprima e conferma. Il giro completo con Tab, nella panoramica e in un repository e alle due larghezze, si chiude sempre; ogni tappa ha un nome, si vede ed è evidenziata. Il fuoco resta dentro i dialoghi e, alla chiusura, torna al pulsante da cui si era partiti.

## Che cosa non è stato provato

- **Windows e Linux**: serve una macchina. Su Windows va controllato in particolare che un'operazione annullata non lasci file `.lock`.
- **Safari e Firefox**: solo Chrome.
- **Lettori di schermo**: controllati nomi e ordine del fuoco, non l'ascolto con VoiceOver o altri.
- **Node 22.22.3**, la versione minima: i test hanno usato Node 26; con Node 24 è stata provata solo la lettura di un workspace. Una versione più vecchia del minimo viene rifiutata con un messaggio chiaro.
- **git 2.36**, la versione minima: usato solo git 2.54. Il minimo era 2.35, ma il controllo dei merge usa `--remerge-diff`, che secondo le note di rilascio di git arriva con la 2.36.0. Una versione più vecchia viene rifiutata all'avvio con un messaggio chiaro.
- **Remoti veri**: fetch, pull e push attraverso la rete, con le credenziali dell'utente.

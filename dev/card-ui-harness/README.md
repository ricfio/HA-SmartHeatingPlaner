# Card UI harness

Avvio rapido dalla root del repository:

```bash
bash start-harness.sh
```

Poi apri:

<http://localhost:8000/dev/card-ui-harness/>

Il selettore **Schedule preset** cambia i programmi mock per provare raggruppamenti da 1 a 7 timeline; il preset iniziale separa giorni feriali e weekend. Le timeline restano visibili; il pulsante a sinistra di ogni riga espande o chiude l’elenco delle relative fasce orarie. In modifica restano visibili tutte le timeline: i preset Lun–Ven e Sab–Dom si combinano (entrambi selezionati equivalgono a Tutti), seguiti dai pulsanti Lun–Dom per personalizzare la selezione.

La pagina importa direttamente il JavaScript della card dalla cartella `custom_components`, quindi ogni ricaricamento usa la versione corrente senza copiare o modificare file dell’harness.

Per eseguire i test di regressione delle interazioni, apri <http://localhost:8000/dev/card-ui-harness/?tests=1>. Il risultato viene mostrato in fondo alla pagina.

Per usare una porta diversa:

```bash
bash start-harness.sh 8080
```

# Card UI harness

Avvio rapido dalla root del repository:

```bash
bash start-harness.sh
```

Poi apri:

<http://localhost:8000/dev/card-ui-harness/>

La pagina importa direttamente il JavaScript della card dalla cartella `custom_components`, quindi ogni ricaricamento usa la versione corrente senza copiare o modificare file dell’harness.

Per usare una porta diversa:

```bash
bash start-harness.sh 8080
```

# Smart Heating Planer

[🇬🇧 English](README.md) · [🇩🇪 Deutsch](README.de.md) · [🇨🇿 Čeština](README.cs.md) · [🇸🇰 Slovenčina](README.sk.md) · [🇵🇱 Polski](README.pl.md) · [🇫🇷 Français](README.fr.md) · 🇮🇹 Italiano

Un'integrazione per Home Assistant con una card per termostati che permette di visualizzare e modificare con un tocco il programma settimanale. Il programma resta memorizzato nel termostato e continua a funzionare anche quando Home Assistant non è raggiungibile.

<p align="center">
  <img src="docs/screenshot.png" alt="Card Smart Heating Planer su smartphone" width="360">
</p>

## Lingue

La card segue la lingua del profilo Home Assistant (`hass.language`). L'inglese è la lingua predefinita e di ripiego. Sono disponibili inglese, tedesco, ceco, slovacco, polacco, francese e italiano.

I testi della card sono nei file `translations/card/<lingua>.json`; quelli del config flow in `translations/<lingua>.json`. Le chiavi mancanti ricadono sull'inglese.

## Funzioni

- Modalità spento, programma e manuale.
- Modifica del programma settimanale direttamente dal termostato.
- Fino a 12 fasce giornaliere, con primo orario obbligatorio `00:00`.
- Copia del programma tra giorni, giorni lavorativi, weekend o tutta la settimana.
- Supporto a condizioni, boost e gruppi di due termostati.
- Card completa e card compatta.

Il programma viene letto e scritto tramite le entity Zigbee2MQTT:

```text
text.<nome>_weekly_schedule_<giorno>
```

Formato:

```text
00:00/18 07:00/21 13:00/20 18:00/21
```

## Termostati compatibili

La card richiede un termostato collegato tramite Zigbee2MQTT che esponga le entity testuali del programma settimanale.

| Produttore | Modello | Fasce/giorno | Temperatura | Programmi 1–3 |
|---|---|---:|---:|---:|
| SONOFF | TRV-ZBT | 12 | 5–30 °C | ✅ |
| SONOFF | TRV-ZBL | 12 | 5–30 °C | ✅ |
| SONOFF | TP-WGZBA | 12 | 5–30 °C | ✅ |
| SONOFF | TRVZB | 6 | 4–35 °C | – |
| Bosch | BTH-RA | 10 | 5–30 °C | – |

Il supporto TP-WGZBA usa lo stesso formato di programma del TRV-ZBT. La card mostra inoltre le impostazioni disponibili del dispositivo: isteresi, sorgente della temperatura, temperatura antigelo, calibrazione, blocco bambini e finestra aperta. I valori non esposti dal dispositivo non vengono mostrati.

Sul TP-WGZBA il programma scelto nella card viene assegnato a `schedule_group_to_edit` senza modificare `schedule_active_group`. È quindi possibile modificare il programma 1, 2 o 3 senza attivarlo.

## Requisiti

- Home Assistant 2025.1 o successivo;
- Zigbee2MQTT con Home Assistant Discovery attivo;
- un termostato compatibile.

## Installazione

In HACS: **Repository personalizzati** → aggiungi `https://github.com/thestealth131205/HA-SmartHeatingPlaner` come **Integration** → installa **Smart Heating Planer** → riavvia Home Assistant.

Poi vai in **Impostazioni → Dispositivi e servizi → Aggiungi integrazione** e seleziona **Smart Heating Planer**. La card viene caricata automaticamente.

## Inserimento della card

```yaml
type: custom:smart-heating-planer-card
entity: climate.riscaldamento
entity2: climate.riscaldamento_2       # opzionale
name: Soggiorno                         # opzionale
max_slots: 6                            # opzionale
boost_entity: switch.riscaldamento_boost # opzionale
```

La card individua automaticamente le entity del programma e dei programmi 1–3 tramite il dispositivo del termostato.

## Note sul programma

Al salvataggio, ogni giorno modificato viene scritto con `text.set_value`. Per i termostati che richiedono 12 fasce, l'ultima fascia viene ripetuta fino a raggiungere il numero previsto dal dispositivo.

Il TP-WGZBA in uso esegue il firmware 4104, che dovrebbe includere la correzione del problema di passaggio di mezzanotte osservato sul firmware 4100. Non sono quindi richieste correzioni o workaround nella card per questo caso.

## Licenza

[GPL-3.0](LICENSE)

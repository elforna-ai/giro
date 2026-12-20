# Giro

App per organizzare il giro di consegne: inserisci le fermate, l'app calcola l'ordine migliore
rispettando le fasce orarie, parte e rientra in filiale. Funziona su iPhone come app installata
dalla schermata Home (PWA), gratis e senza account.

## Installazione su iPhone
1. Apri il link dell'app in **Safari**.
2. Tocca **Condividi** (il quadrato con la freccia) → **Aggiungi alla schermata Home**.
3. Apri Giro dall'icona: la prima volta imposta la **filiale** in Impostazioni.

## Come funziona
- **Indirizzi**: Photon (OpenStreetMap). Se un numero civico non c'è, usa “Mappa” e sposta il punto.
- **Tempi di guida**: server pubblico OSRM. Se non risponde, l'app usa una stima (avviso “Tempi stimati”).
- **Ottimizzazione**: calcolata sul telefono (js/optimizer.js), con fasce orarie e fermate “prima/ultima”.
- **Dati**: restano sul telefono (IndexedDB). Fai ogni tanto un backup da Impostazioni.

## Sviluppo
Nessuna compilazione: sono file statici. Prova in locale con `python3 -m http.server` e apri
http://localhost:8000. Test dell'ottimizzatore: `node test/optimizer.test.mjs`.

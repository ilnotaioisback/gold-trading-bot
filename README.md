# Gold Trading Bot

Bot Telegram che mostra il prezzo spot reale dell'oro (XAU/USD) e segnali di analisi tecnica (RSI, MACD, EMA).
Utenti gratuiti: 3 segnali al giorno. Utenti Premium: segnali illimitati e alert automatici ogni 4 ore.

> ⚠️ Solo a scopo informativo/educativo. Non è consulenza finanziaria.

## Fonte del prezzo
Prezzo spot da `https://api.gold-api.com/price/XAU`, letto ogni `PRICE_INTERVAL_SEC` secondi (60 di default)
e salvato nella tabella `price_history`. Gli indicatori servono almeno 60 campioni: al primo avvio
i segnali sono disponibili dopo circa un'ora. Se il prezzo non cambia da più di 15 minuti
(mercato chiuso, nel weekend) il bot non dà segnali.

## Variabili d'ambiente
Vedi `.env.example`. Obbligatorie: `BOT_TOKEN` e `DATABASE_URL`.

## Deploy su Fly.io
```bash
fly secrets set BOT_TOKEN=... ADMIN_ID=... PREMIUM_CONTACT=@tuo_username
fly postgres attach <nome-database>   # imposta DATABASE_URL
fly deploy
fly scale count 1                     # una sola istanza: il polling non ammette duplicati
```

## Comandi
Utenti: `/start` `/prezzo` `/segnale` `/analisi` `/premium` `/mioid` `/aiuto`

Admin (solo l'utente con ID = `ADMIN_ID`):
- `/attiva <user_id> [giorni]`: attiva o prolunga il Premium (30 giorni di default)
- `/disattiva <user_id>`: toglie il Premium
- `/utenti`: numero di utenti e di Premium attivi

# Worker container per Raspberry Pi 3

Piccolo servizio HTTP che esegue `scripts/upload-card.js` in un container.
Serve a far chiamare la generazione/upload delle card da n8n senza dare all'agente
accesso a una shell.

## Cosa fa

- `POST /upload` accetta un prompt, genera immagine e audio con le API già usate
  dal CLI, converte con ffmpeg e carica su Supabase.
- `POST /batch` accoda fino a 20 card e risponde subito con un `batchId`;
  `GET /batch/<id>` dice quante sono pronte, quante fallite e perché.
- I job vengono eseguiti **in serie** (`MAX_QUEUE`, default 2) per non saturare
  il 1 GB di RAM del Pi 3.
- `requestId` rende le chiamate ripetibili: un secondo invio dello stesso job
  restituisce il risultato in cache invece di creare un'altra card.
- `GET /health` mostra stato, versione di ffmpeg e presenza delle variabili
  d'ambiente, senza esporre i valori. La voce usa Google Cloud TTS
  (`GOOGLE_TTS_API_KEY`), gli effetti ElevenLabs.
- Gli endpoint `/app/*` servono la feature dell'app: verificano il token
  Supabase dell'utente, controllano che la categoria sia sua, applicano la
  quota giornaliera e creano una sola card `effects` nella sua cartella.

L'idempotenza copre i retry dello stesso `requestId`, ma il CLI non è
transazionale: se il job muore dopo l'inserimento nel DB ma prima della
risposta, un `retry: true` può creare una seconda card. In quel caso controlla
ed eventualmente elimina la card prima di riprovare.

## Limiti importanti

- È esposto solo il comando `cards add` (alias storico `upload`) da prompt. Il
  comando `cards video` non è disponibile: la codifica H.264 di un video è
  troppo pesante per un Pi 3.
- `upload` scrive nella tabella **`user_cards`** e usa i path
  `<user_id>/...` nel bucket. **Non crea contenuti pubblici** in
  `soundpad_public_cards` / `public/<card_uuid>/...`: per quello serve una
  variante con `service_role`, che non è inclusa qui.
- Per `/upload` e `/batch` il CLI fa login con `SUPABASE_EMAIL` +
  `SUPABASE_PASSWORD`, non con `service_role`. Gli endpoint `/app/*` usano
  invece il token del singolo utente e le RLS.

## Avvio rapido

```bash
cp worker/.env.example worker/.env
chmod 600 worker/.env
# modifica worker/.env con token, Supabase e chiavi AI

cd worker
docker compose up -d --build
```

Verifica:

```bash
curl http://localhost:8787/health
```

## Build per Raspberry Pi 3

Controlla l'architettura del sistema sul Pi:

```bash
uname -m
```

- `armv7l` → `linux/arm/v7`
- `aarch64` → `linux/arm64`

### Build consigliata da un computer x86

```bash
docker buildx build --platform linux/arm/v7 \
  -t soundpad-worker:armv7 -f worker/Dockerfile .
```

Per un sistema a 64 bit:

```bash
docker buildx build --platform linux/arm64 \
  -t soundpad-worker:arm64 -f worker/Dockerfile .
```

Trasferimento sul Pi senza registry:

```bash
docker save soundpad-worker:armv7 | gzip | \
  ssh pi@raspberrypi 'gunzip | docker load'
```

Poi, sul Pi:

```bash
cd worker
WORKER_IMAGE=soundpad-worker:armv7 docker compose up -d
```

In alternativa puoi compilare direttamente sul Pi con
`cd worker && docker compose up -d --build`, ma su un Pi 3 è lento e può
richiedere swap.

## API

### `POST /upload`

```bash
curl -X POST http://pi:8787/upload \
  -H "Authorization: Bearer $WORKER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "Un leone ruggente nella savana",
    "name": "Leone",
    "category": "00000000-0000-0000-0000-000000000000",
    "audioMode": "voice",
    "seconds": 5,
    "requestId": "test-1"
  }'
```

Header:

```http
Authorization: Bearer <WORKER_TOKEN>
Content-Type: application/json
```

Body:

```json
{
  "prompt": "Un leone ruggente nella savana",
  "name": "Leone",
  "category": "Animali",
  "audioMode": "voice",
  "seconds": 5,
  "additionalInfo": "stile illustrazione per bambini",
  "requestId": "n8n-execution-123"
}
```

Campi:

| Campo | Obbligatorio | Note |
|---|---|---|
| `prompt` | sì | Descrizione visiva per l'immagine; in `voice` è anche il testo pronunciato, ma solo se `name` non è indicato; in `effects` guida solo l'effetto. Per ElevenLabs il testo viene troncato a 450 caratteri sul confine di una parola; il prompt dell'immagine resta intero |
| `category` | sì | UUID o nome della categoria Supabase |
| `name` | no | Etichetta della card e testo pronunciato in `voice` e `effects`; default: primi 35 caratteri del prompt |
| `audioMode` | no | `voice` (default), `music`, `effects`; in `effects` il nome è letto da Google Cloud TTS e ElevenLabs genera solo l'effetto |
| `seconds` | no | Solo `music` (1-600) ed `effects` (0,5-30, applicato al solo effetto); in `voice` la durata dipende dal testo e il campo viene ignorato |
| `additionalInfo` | no | Dettagli extra **solo visivi**: viene accodato al prompt per l'immagine (e per musica/effetti), mai pronunciato |
| `requestId` | no | Chiave di idempotenza; default UUID generato |
| `retry` | no | `true` per rieseguire un job fallito con lo stesso `requestId` |

Risposta riuscita:

```json
{
  "ok": true,
  "cached": false,
  "requestId": "n8n-execution-123",
  "cardId": "11111111-1111-4111-8111-111111111111",
  "exitCode": 0,
  "timedOut": false,
  "durationMs": 42000,
  "stdout": "...",
  "stderr": "..."
}
```

Se il CLI fallisce la risposta è `502` con `ok: false` e gli ultimi log in
`stdout`/`stderr`.

Per ottenere gli UUID delle categorie puoi usare il CLI dentro il container:

```bash
docker compose exec worker node scripts/upload-card.js categories list --json
```

Altri stati:

- `401`: token mancante o errato.
- `409`: stesso `requestId` già in esecuzione.
- `429`: coda piena; riprova più tardi.
- `502`: job fallito o già fallito in cache.

### `GET /health`

Non richiede token e non espone segreti. Risponde `503` se ffmpeg non è
disponibile.

### `POST /batch`

Accoda fino a `MAX_BATCH` card (default 20) e risponde **subito** con un
`batchId`: la generazione prosegue in background, una card per volta, sulla
stessa coda seriale di `/upload`.

```bash
curl -X POST http://pi:8787/batch \
  -H "Authorization: Bearer $WORKER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "batchId": "cucina-2026-11-29",
    "cards": [
      { "name": "Cucchiaio", "prompt": "a wooden spoon on a kitchen table", "category": "Animali" },
      { "name": "Forchetta", "category": "Animali", "audioMode": "effects", "seconds": 3 }
    ]
  }'
```

- Header: come `/upload` (`Authorization: Bearer <WORKER_TOKEN>`).
- Ogni card accetta gli stessi campi di `/upload`; `prompt` può mancare e
  ricade su `name` (come fa il sottoworkflow n8n).
- `batchId` è facoltativo: se manca viene generato. Ripetere la stessa
  richiesta con lo stesso `batchId` e lo stesso numero di card restituisce
  `202` con `cached: true` senza duplicare nulla; con un numero diverso è `409`.
- Ogni card riceve `requestId` = `<batchId>-<indice>`, quindi un retry è
  idempotente anche a livello di singolo job.
- Se **una** card non è valida non viene accodato nulla: `400` con
  `details.cards = [{ index, error }]`.
- `429` se la coda è già piena (`MAX_BATCH_QUEUE`, default = `MAX_BATCH`).

Risposta `202`:

```json
{
  "ok": true,
  "cached": false,
  "batchId": "cucina-2026-11-29",
  "total": 2,
  "requestIds": ["cucina-2026-11-29-0", "cucina-2026-11-29-1"],
  "status": "/batch/cucina-2026-11-29"
}
```

### `GET /batch/<batchId>`

Richiede lo stesso token. Lo stato è ricostruito dai job su disco, quindi
sopravvive al riavvio del worker.

```json
{
  "ok": true,
  "batchId": "cucina-2026-11-29",
  "createdAt": "2026-11-29T18:00:00.000Z",
  "total": 2,
  "succeeded": 1,
  "failed": 0,
  "running": 1,
  "pending": 0,
  "finished": false,
  "cards": [
    { "index": 0, "requestId": "cucina-2026-11-29-0", "status": "succeeded", "cardId": "11111111-1111-4111-8111-111111111111" },
    { "index": 1, "requestId": "cucina-2026-11-29-1", "status": "running" }
  ]
}
```

`status` per card: `pending` (in coda), `running`, `succeeded`, `failed` (con
`error`). `finished` è `true` quando tutte le card sono concluse. `404` se il
`batchId` non esiste.

> Attenzione: la coda è seriale. Un batch da 20 card tiene il worker occupato
> per 10-30 minuti e nel frattempo `/upload` risponde `429` appena la coda
> supera `MAX_QUEUE`.

## API app (utenti loggati)

Questi endpoint non sono pensati per essere chiamati direttamente dal browser:
richiedono sia il token del worker sia il token Supabase dell'utente. Il
workflow `worker/n8n-app-workflow.json` fa da ingresso pubblico e inoltra
entrambe le credenziali.

| Endpoint | Header | Body / risposta |
| --- | --- | --- |
| `POST /app/cards` | `Authorization: Bearer <WORKER_TOKEN>` + `X-User-Access-Token: <jwt utente>` | `{name, prompt, categoryId, requestId}` → `202 {requestId, status: "pending", quota}` |
| `GET /app/cards/<requestId>` | gli stessi | `{status: pending\|running\|succeeded\|failed, cardId?, error?, quota}` |
| `GET /app/quota` | gli stessi | `{limit, used, remaining, resetAt}` |

Regole applicate dal worker:

- `name` e `prompt` obbligatori; prompt massimo 450 caratteri;
- `categoryId` deve essere l'UUID di una categoria **dell'utente del token**;
- la card è sempre `audioMode=effects`, con `APP_EFFECT_SECONDS` (default 5);
- un solo job attivo per utente e coda globale limitata;
- quota giornaliera letta da Supabase con `reserve_card_generation()`;
- il token utente viene passato al CLI solo via env del processo figlio e non
  viene mai scritto nei job su disco.

Prima di usarla applica `supabase-card-generation-limits.sql` dal SQL Editor.
Il limite normale è 5; per cambiarlo a un utente:

```sql
insert into public.card_generation_limits (user_id, daily_limit, note)
select id, 20, 'Beta tester' from auth.users
where email = 'persona@example.com'
on conflict (user_id) do update
set daily_limit = excluded.daily_limit,
    note = excluded.note,
    updated_at = now();
```

Eliminando la riga si torna a 5; `daily_limit = 0` blocca l'utente.

### Workflow app in n8n

Importa `worker/n8n-app-workflow.json`, verifica URL del worker e token nel
nodo **Worker app API**, poi attiva il workflow. Il webhook pubblico è
`POST /webhook/soundpad-card-app` e accetta `{action: "quota"}`,
`{action: "create", ...}` e `{action: "status", requestId}` con
l'header `Authorization: Bearer <jwt Supabase>`.

Il workflow include anche un webhook `OPTIONS` per il preflight CORS. Se la
tua versione di n8n non lo gestisce, abilita a livello di istanza
`N8N_CORS_ENABLED=true` e `N8N_CORS_ALLOW_ORIGIN=https://soundpad.antoniogiordano.dev`.

## Uso da n8n

Nel nodo **HTTP Request**:

- Method: `POST`
- URL: `http://<ip-del-pi>:8787/upload`
- Authentication: Header Auth / Generic Credential
  - Name: `Authorization`
  - Value: `Bearer <WORKER_TOKEN>`
- Send Body: JSON
- Body:

```json
{
  "prompt": "{{ $json.prompt }}",
  "name": "{{ $json.name }}",
  "category": "{{ $json.category_id }}",
  "audioMode": "voice",
  "requestId": "{{ $execution.id }}"
}
```

- Timeout: almeno `600000` ms (10 minuti), coerente con `JOB_TIMEOUT_MS`.

Per l'agente: dagli un tool HTTP con schema JSON, **non** un tool che esegue
comandi shell. Il worker valida i campi e non accetta comandi arbitrari.

### Workflow MCP pronti

Due JSON importabili in n8n (**Workflows → Import from File**):

| File | Ruolo |
| --- | --- |
| `worker/n8n-worker-upload.json` | validazione deterministica dei parametri + chiamata `POST /upload` |
| `worker/n8n-mcp-workflow.json` | MCP Server Trigger con i tool `crea_card`, `crea_cards_batch`, `stato_batch` e `worker_health` |

`crea_cards_batch` e `stato_batch` sono tool HTTP diretti su `POST /batch` e
`GET /batch/<id>`: non serve un sottoworkflow per il batch, il worker tiene lo
stato e ogni card ha `requestId` = `<batchId>-<indice>` (retry idempotente).

`crea_card` è un **Call n8n Workflow Tool** che punta al primo workflow: il
server MCP resta sottile, mentre normalizzazione, default e messaggi di errore
vivono in un solo punto. Contratto dei campi:

| Campo | Ruolo |
| --- | --- |
| `name` | etichetta della card **e** parola pronunciata in `voice` e `effects` (in italiano) |
| `prompt` | descrizione per l'immagine e, in `music`/`effects`, anche per il suono (la CLI ha un solo `--prompt`); se manca si usa `name` |
| `category` | nome o UUID della categoria |
| `audioMode` | `voice` / `music` / `effects` |
| `seconds` | durata audio |

Regole applicate prima di toccare il worker:

- `name` obbligatorio, max 200 caratteri
- `category` obbligatorio (nome o UUID), max 200 caratteri
- `prompt` facoltativo, max 2000 caratteri; default `name`
- `audioMode` in `voice` / `music` / `effects` (default `voice`, case-insensitive)
- `seconds` solo per `music` (1-600) ed `effects` (0,5-30, applicato al solo
  effetto); in `voice` viene scartato, perché la durata dipende dal testo
- `additionalInfo` non è esposto dal tool MCP, per non confondere il modello;
  il worker e il CLI continuano ad accettarlo come dettaglio visivo
- `prompt` va scritto **sempre in inglese**, `name` resta in italiano: la
  regola vive nelle descrizioni dei tool (è il modello a doverla seguire, non
  c'è un controllo deterministico)
- `requestId` facoltativo, `[A-Za-z0-9._-]{1,100}`

Un input non valido non fa fallire l'esecuzione: il workflow risponde
`{ ok: false, error, dettagli }`, così il client MCP riceve un messaggio
utilizzabile invece di un errore di nodo. Anche un worker irraggiungibile
(`onError: continueRegularOutput`) torna come `{ ok: false, error }`.

Dopo l'import del workflow MCP va selezionato il sottoworkflow nel nodo
`crea_card` (campo **Workflow**): il JSON contiene il segnaposto
`SOSTITUISCI_CON_ID_DEL_WORKFLOW_UPLOAD`, perché gli ID cambiano a ogni
istanza. I due file contengono `WORKER_TOKEN` in chiaro e sono in `.gitignore`.

Da n8n le card finiscono **sempre** in `user_cards`: `buildArgs` non passa mai
`--public`, quindi `--category` viene risolto solo tra le categorie personali e
le categorie pubbliche non sono raggiungibili. Il tool `crea_card` lo dichiara
esplicitamente, e la validazione rifiuta i campi che contengono ancora
un'espressione `{{ ... }}` non valutata (campo n8n lasciato in modalità
*fixed*), che altrimenti arriva al CLI come testo.

In un **Call n8n Workflow Tool** ogni `$fromAI('campo', 'descrizione', 'tipo')`
senza quarto argomento diventa **obbligatorio** nello schema del tool: se il
modello omette il campo la chiamata fallisce con `did not match schema` prima
di arrivare al sottoworkflow. Per i campi facoltativi serve sempre un default,
anche vuoto: `$fromAI('name', '...', 'string', '')`.

## Variabili principali

| Variabile | Default | Note |
|---|---|---|
| `WORKER_TOKEN` | — | Obbligatorio |
| `SUPABASE_URL` | — | Obbligatorio per upload remoti |
| `SUPABASE_ANON_KEY` | — | Obbligatorio per upload remoti |
| `SUPABASE_EMAIL` | — | Login utente del CLI |
| `SUPABASE_PASSWORD` | — | Password del CLI |
| `GEMINI_API_KEY` | — | Immagini Nano Banana e musica Lyria |
| `GOOGLE_TTS_API_KEY` | — | Voce Google Cloud Text-to-Speech |
| `GOOGLE_TTS_VOICE` | casuale | Voce fissa o `FEMALE`/`MALE` |
| `GOOGLE_TTS_LANGUAGE_CODE` | `it-IT` | Lingua della voce |
| `GOOGLE_TTS_PITCH` | casuale `-2..2` | Pitch in semitoni |
| `GOOGLE_TTS_SPEAKING_RATE` | casuale `0.92..1.08` | Velocità di lettura |
| `ELEVENLABS_API_KEY` | — | Audio `effects` |
| `PORT` | `8787` | Porta interna |
| `MAX_QUEUE` | `2` | Job in coda + in esecuzione per `/upload` |
| `APP_EFFECT_SECONDS` | `5` | Durata dell'effetto per le card create da `/app/cards` |
| `MAX_BATCH` | `20` | Card massime per `POST /batch` |
| `MAX_BATCH_QUEUE` | `= MAX_BATCH` | Job totali in coda accettati da un batch |
| `JOB_TIMEOUT_MS` | `600000` | Timeout per job |
| `MAX_LOG_CHARS` | `20000` | Log restituiti a n8n |
| `DATA_DIR` | `/data` | Stato dei job (`jobs/`) e dei batch (`batches/`) |

## Sicurezza

- Tieni `worker/.env` fuori da Git; il file è già in `.gitignore`.
- Non esporre la porta `8787` su Internet senza HTTPS/reverse proxy e firewall.
- Se metti un reverse proxy davanti al worker, aumenta i timeout (almeno 10 minuti)
  per non interrompere i job di generazione.
- Non mettere `SUPABASE_SERVICE_ROLE_KEY` nel worker attuale: il CLI non lo usa.
- Il worker può generare costi su Gemini/Google TTS/ElevenLabs: protegge il token e
  limita la coda.

## Problemi comuni

- **`exec format error`**: immagine compilata per l'architettura sbagliata.
  Controlla `uname -m` e rifai la build con `--platform` corretto.
- **`401`**: header `Authorization` assente o token diverso da `WORKER_TOKEN`.
- **`429`**: ci sono già `MAX_QUEUE` job; attendi o aumenta il valore (con
  cautela sul Pi 3).
- **`409`**: lo stesso `requestId` è ancora in esecuzione.
- **`502`**: guarda `stderr` nella risposta; spesso manca una API key o le
  credenziali Supabase.
- **`ffmpeg non trovato`**: l'immagine non è stata costruita dal Dockerfile
  corretto.
- **Build lentissima o OOM sul Pi**: compila da un computer x86 e trasferisci
  l'immagine con `docker save`/`docker load`.

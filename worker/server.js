#!/usr/bin/env node
/**
 * Worker HTTP per scripts/upload-card.js.
 *
 * Pensato per girare in un container su Raspberry Pi 3 e essere chiamato da
 * n8n. Non esegue comandi arbitrari: accetta solo i campi previsti e li passa
 * al CLI con spawn + array di argomenti (niente shell).
 *
 * Endpoint:
 *   GET  /health             stato del worker (pubblico, senza segreti)
 *   POST /upload             crea una card via prompt AI (account del worker)
 *   POST /app/cards          crea una card effects per l'utente del token
 *   GET  /app/cards/<id>     stato di un job dell'app
 *   GET  /app/quota          quota giornaliera dell'utente
 *
 * `category` accetta l'UUID oppure il nome della categoria: il CLI risolve il
 * nome sull'account connesso. Gli endpoint /app/* richiedono anche
 * X-User-Access-Token e scrivono come quell'utente tramite RLS.
 *
 * Variabili d'ambiente principali:
 *   WORKER_TOKEN       obbligatorio, Bearer token per /upload
 *   SUPABASE_*         usate da upload-card.js per il login e l'upload
 *   GEMINI_API_KEY     immagini (Nano Banana) e musica (Lyria)
 *   GOOGLE_TTS_API_KEY voce Google Cloud Text-to-Speech
 *   GOOGLE_TTS_VOICE / GOOGLE_TTS_LANGUAGE_CODE / GOOGLE_TTS_PITCH /
 *   GOOGLE_TTS_SPEAKING_RATE  override facoltativi della voce
 *   ELEVENLABS_API_KEY effetti audio
 *   DATA_DIR           dove salvare lo stato dei job (default: /data)
 *   APP_DIR            radice del progetto nel container (default: /app)
 *   MAX_QUEUE          job in coda + in esecuzione (default: 2)
 *   JOB_TIMEOUT_MS     timeout per singolo job (default: 10 minuti)
 */

import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const APP_DIR = process.env.APP_DIR || ROOT;
const SCRIPT = process.env.UPLOAD_SCRIPT || join(APP_DIR, "scripts", "upload-card.js");
const DATA_DIR = process.env.DATA_DIR || join(APP_DIR, ".worker-data");
const JOBS_DIR = join(DATA_DIR, "jobs");
const BATCHES_DIR = join(DATA_DIR, "batches");

const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 8787);
const TOKEN = process.env.WORKER_TOKEN || "";
const CHILD_ENV = { ...process.env };
delete CHILD_ENV.WORKER_TOKEN;
// I job dell'app ricevono il token utente solo via env del processo figlio.
// Non deve mai finire nei job admin o nei file persistiti.
delete CHILD_ENV.SUPABASE_ACCESS_TOKEN;
delete CHILD_ENV.SUPABASE_USER_ID;

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "";
const rawAppEffectSeconds = Number(process.env.APP_EFFECT_SECONDS || 5);
const APP_EFFECT_SECONDS =
  Number.isFinite(rawAppEffectSeconds) &&
  rawAppEffectSeconds >= 0.5 &&
  rawAppEffectSeconds <= 30
    ? rawAppEffectSeconds
    : 5;
const APP_PROMPT_MAX = 450;
const APP_NAME_MAX = 200;
const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS || 10 * 60 * 1000);
const MAX_QUEUE = Number(process.env.MAX_QUEUE || 2);
// Card per batch e job in coda accettati da un batch. Il batch è fire-and-forget:
// con la coda seriale 20 card sono ~20 volte 30-90 secondi.
const MAX_BATCH = Number(process.env.MAX_BATCH || 20);
const MAX_BATCH_QUEUE = Number(process.env.MAX_BATCH_QUEUE || MAX_BATCH);
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 256 * 1024);
const MAX_LOG_CHARS = Number(process.env.MAX_LOG_CHARS || 20_000);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_IN_TEXT_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const JOB_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;

if (!TOKEN) {
  console.error("[worker] WORKER_TOKEN mancante: il worker non può partire.");
  process.exit(1);
}

class HttpError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const jobs = new Map();
const batches = new Map();
let queueDepth = 0;
let queueTail = Promise.resolve();
// Prenotazioni in memoria per non consumare quota se la coda si riempie
// mentre verifichiamo utente/categoria, e per impedire due job app simultanei
// dello stesso utente.
let appQueueReservations = 0;
const appPendingUsers = new Set();

function send(res, status, body, extraHeaders = {}) {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function isAuthorized(req) {
  const header = req.headers.authorization || "";
  const expected = `Bearer ${TOKEN}`;
  const actualBuffer = Buffer.from(header);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(actualBuffer, expectedBuffer);
}

function readUserToken(req) {
  const raw = req.headers["x-user-access-token"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const token = String(value || "")
    .trim()
    .replace(/^Bearer\s+/i, "");
  if (!token) throw new HttpError(401, "Token utente mancante.");
  if (token.length > 8192) throw new HttpError(400, "Token utente non valido.");
  return token;
}

async function supabaseRequest(
  path,
  { token, method = "GET", body = null, timeoutMs = 15000 } = {},
) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw new HttpError(
      503,
      "SUPABASE_URL e SUPABASE_ANON_KEY devono essere configurati nel worker.",
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let text;
  try {
    response = await fetch(`${SUPABASE_URL}${path}`, {
      method,
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token || SUPABASE_ANON_KEY}`,
        ...(body !== null ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    text = await response.text();
  } catch (error) {
    const message =
      error?.name === "AbortError"
        ? `timeout dopo ${timeoutMs / 1000}s`
        : error?.message || String(error);
    throw new HttpError(502, `Supabase non raggiungibile: ${message}`);
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!response.ok) {
    const reason =
      (data && typeof data === "object"
        ? data.message || data.error_description || data.error || data.hint
        : null) ||
      (typeof data === "string" ? data : "") ||
      `HTTP ${response.status}`;
    if (response.status === 401) {
      throw new HttpError(401, "Sessione utente non valida o scaduta.");
    }
    if (response.status === 403) {
      throw new HttpError(403, "Operazione non autorizzata per questo utente.");
    }
    throw new HttpError(502, `Supabase ${response.status}: ${reason}`);
  }

  return data;
}

async function verifyAppUser(token) {
  const user = await supabaseRequest("/auth/v1/user", { token });
  if (!user?.id) throw new HttpError(401, "Sessione utente non valida.");
  return { id: user.id, email: user.email || null };
}

async function verifyUserCategory(token, categoryId) {
  const data = await supabaseRequest(
    `/rest/v1/user_categories?id=eq.${encodeURIComponent(categoryId)}&select=id,name`,
    { token },
  );
  if (!Array.isArray(data) || data.length !== 1) {
    throw new HttpError(404, "Categoria personale non trovata.");
  }
  return data[0];
}

async function reserveAppQuota(token, requestId) {
  const quota = await supabaseRequest("/rest/v1/rpc/reserve_card_generation", {
    token,
    method: "POST",
    body: { p_request_id: requestId },
  });
  if (!quota || typeof quota.allowed !== "boolean") {
    throw new HttpError(502, "Risposta quota non valida da Supabase.");
  }
  return quota;
}

async function fetchAppQuota(token) {
  return supabaseRequest("/rest/v1/rpc/get_card_generation_quota", {
    token,
    method: "POST",
    body: {},
  });
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, `Body troppo grande (massimo ${MAX_BODY_BYTES} byte).`);
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Body JSON non valido.");
  }
}

function readString(value, field, { required = false, max = 200 } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new HttpError(400, `Campo obbligatorio: ${field}.`);
    return null;
  }
  if (typeof value !== "string") {
    throw new HttpError(400, `Il campo ${field} deve essere una stringa.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (required) throw new HttpError(400, `Campo obbligatorio: ${field}.`);
    return null;
  }
  if (trimmed.length > max) {
    throw new HttpError(400, `Il campo ${field} supera ${max} caratteri.`);
  }
  return trimmed;
}

function parseInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Il body deve essere un oggetto JSON.");
  }

  const prompt = readString(body.prompt, "prompt", { required: true, max: 2000 });
  const category = readString(body.category, "category", { required: true, max: 200 });
  const explicitName = readString(body.name, "name", { max: 200 });
  const name = explicitName || prompt.slice(0, 35).trim();
  const additionalInfo = readString(
    body.additionalInfo ?? body.additional_info,
    "additionalInfo",
    { max: 1000 },
  );

  const audioMode = (
    readString(body.audioMode ?? body.audio_mode, "audioMode", { max: 20 }) || "voice"
  ).toLowerCase();
  if (!["voice", "music", "effects"].includes(audioMode)) {
    throw new HttpError(400, 'audioMode deve essere "voice", "music" o "effects".');
  }

  let seconds = null;
  const rawSeconds = body.seconds;
  if (rawSeconds !== undefined && rawSeconds !== null && rawSeconds !== "") {
    seconds = Number(rawSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 600) {
      throw new HttpError(400, "seconds deve essere un numero tra 0 e 600.");
    }
  }

  const rawRequestId = body.requestId ?? body.request_id;
  const requestId =
    rawRequestId === undefined || rawRequestId === null || rawRequestId === ""
      ? randomUUID()
      : String(rawRequestId).trim();
  if (!JOB_ID_RE.test(requestId)) {
    throw new HttpError(
      400,
      "requestId può contenere solo lettere, numeri, punto, underscore e trattino (max 100).",
    );
  }

  return {
    prompt,
    name,
    // --name viene passato al CLI solo se il chiamante lo ha indicato: senza
    // nome il CLI lo ricava dal prompt e pronuncia il prompt intero.
    nameProvided: Boolean(explicitName),
    category,
    additionalInfo,
    audioMode,
    seconds,
    requestId,
    retry: body.retry === true,
  };
}

function buildArgs(input) {
  // Forma --flag=valore: evita che un prompt che inizia con "--" venga
  // interpretato come un flag dal parser del CLI.
  const args = [
    "cards",
    "add",
    `--prompt=${input.prompt}`,
    `--category=${input.category}`,
    `--audio-mode=${input.audioMode}`,
  ];
  if (input.nameProvided) args.push(`--name=${input.name}`);
  if (input.additionalInfo) args.push(`--additional-info=${input.additionalInfo}`);
  if (input.seconds !== null) args.push(`--seconds=${String(input.seconds)}`);
  return args;
}

function appendLog(current, chunk) {
  const next = current + chunk.toString("utf8");
  return next.length > MAX_LOG_CHARS ? next.slice(-MAX_LOG_CHARS) : next;
}

function extractCardId(stdout) {
  const marker = stdout.lastIndexOf("Card creata con successo");
  if (marker < 0) return null;
  const match = UUID_IN_TEXT_RE.exec(stdout.slice(marker));
  return match ? match[0] : null;
}

function runCli(args, extraEnv = null) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let jobTimer = null;
    let killTimer = null;

    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: APP_DIR,
      env: extraEnv ? { ...CHILD_ENV, ...extraEnv } : CHILD_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (jobTimer) clearTimeout(jobTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ ...result, durationMs: Date.now() - startedAt });
    };

    child.stdout.on("data", (chunk) => {
      stdout = appendLog(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = appendLog(stderr, chunk);
    });
    child.on("error", (error) => {
      finish({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        cardId: null,
        stdout,
        stderr: `${stderr}\n${error.message}`.trim(),
      });
    });
    child.on("close", (code, signal) => {
      finish({
        ok: !timedOut && code === 0,
        exitCode: code,
        signal,
        timedOut,
        cardId: extractCardId(stdout),
        stdout,
        stderr,
      });
    });

    jobTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
    }, JOB_TIMEOUT_MS);
    jobTimer.unref?.();
  });
}

function enqueue(task) {
  queueDepth += 1;
  const run = queueTail.then(task, task);
  queueTail = run.catch(() => {});
  return run.finally(() => {
    queueDepth -= 1;
  });
}

async function persistJob(job) {
  const file = join(JOBS_DIR, `${job.requestId}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(job), { mode: 0o600 });
  await rename(tmp, file);
}

async function persistBatch(batch) {
  const file = join(BATCHES_DIR, `${batch.batchId}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(batch), { mode: 0o600 });
  await rename(tmp, file);
}

async function loadBatches() {
  let files = [];
  try {
    files = await readdir(BATCHES_DIR);
  } catch {
    return;
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const batch = JSON.parse(await readFile(join(BATCHES_DIR, file), "utf8"));
      if (!batch?.batchId || !Array.isArray(batch.requestIds)) continue;
      batches.set(batch.batchId, batch);
    } catch {
      // File corrotto: il batch non è più consultabile, i job restano.
    }
  }
}

async function loadJobs() {
  let files = [];
  try {
    files = await readdir(JOBS_DIR);
  } catch {
    return;
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const job = JSON.parse(await readFile(join(JOBS_DIR, file), "utf8"));
      if (!job?.requestId) continue;
      if (job.status === "running" || job.status === "queued") {
        job.status = "failed";
        job.finishedAt = new Date().toISOString();
        job.error = "Worker riavviato mentre il job era in esecuzione.";
      }
      jobs.set(job.requestId, job);
    } catch {
      // File corrotto: lo ignoriamo e lasciamo ripartire il job.
    }
  }
}

function checkFfmpeg() {
  const result = spawnSync("ffmpeg", ["-version"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.error || result.status !== 0) return null;
  return (result.stdout || "").split("\n")[0].trim() || "ffmpeg";
}

function healthPayload() {
  const ffmpeg = checkFfmpeg();
  return {
    ok: Boolean(ffmpeg),
    node: process.version,
    ffmpeg,
    uptimeSeconds: Math.round(process.uptime()),
    queue: { depth: queueDepth, max: MAX_QUEUE, batchMax: MAX_BATCH },
    jobs: jobs.size,
    batches: batches.size,
    app: {
      enabled: Boolean(SUPABASE_URL && SUPABASE_ANON_KEY),
      effectSeconds: APP_EFFECT_SECONDS,
    },
    env: {
      supabaseUrl: Boolean(process.env.SUPABASE_URL),
      supabaseAnonKey: Boolean(process.env.SUPABASE_ANON_KEY),
      supabaseEmail: Boolean(process.env.SUPABASE_EMAIL),
      supabasePassword: Boolean(process.env.SUPABASE_PASSWORD),
      gemini: Boolean(process.env.GEMINI_API_KEY),
      googleTts: Boolean(process.env.GOOGLE_TTS_API_KEY),
      elevenLabs: Boolean(
        process.env.ELEVENLABS_API_KEY || process.env.ELEVENLABS_TOKEN,
      ),
    },
  };
}

// Il job nasce in coda: "queued" finché la coda seriale non lo avvia.
function newJob(input) {
  return {
    requestId: input.requestId,
    // I job dell'app sono associati all'utente verificato; il token resta
    // soltanto nella closure del processo e non viene mai persistito.
    userId: input.userId || null,
    app: Boolean(input.app),
    quota: input.quota || null,
    status: "queued",
    createdAt: new Date().toISOString(),
    input: {
      prompt: input.prompt,
      name: input.name,
      category: input.category,
      audioMode: input.audioMode,
      seconds: input.seconds,
      additionalInfo: input.additionalInfo,
    },
  };
}

function isInFlight(job) {
  return job?.status === "running" || job?.status === "queued";
}

// Avvia un job e restituisce { cached } se l'esito è già noto, altrimenti
// { job, promise }. /upload aspetta la promise, /batch no.
async function startJob(input, { queueCap = MAX_QUEUE } = {}) {
  const existing = jobs.get(input.requestId);

  if (existing?.status === "succeeded") {
    return {
      cached: {
        ok: true,
        cached: true,
        requestId: input.requestId,
        ...existing.result,
      },
    };
  }
  if (isInFlight(existing)) {
    throw new HttpError(409, "Job già in esecuzione con questo requestId.", {
      requestId: input.requestId,
    });
  }
  if (existing?.status === "failed" && !input.retry) {
    return {
      cached: {
        ok: false,
        cached: true,
        requestId: input.requestId,
        error: existing.error || "Job fallito.",
        ...existing.result,
      },
    };
  }

  if (queueDepth >= queueCap) {
    throw new HttpError(429, `Coda piena (${queueCap} job). Riprova più tardi.`);
  }

  const job = newJob(input);
  jobs.set(input.requestId, job);

  try {
    await persistJob(job);
  } catch (error) {
    jobs.delete(input.requestId);
    throw new HttpError(500, `Impossibile salvare lo stato del job: ${error.message}`);
  }

  const promise = enqueue(async () => {
    job.status = "running";
    job.startedAt = new Date().toISOString();
    try {
      await persistJob(job);
    } catch (error) {
      console.error(`[worker] impossibile salvare il job ${job.requestId}: ${error.message}`);
    }

    const run = await runCli(
      buildArgs(input),
      input.app ? { SUPABASE_ACCESS_TOKEN: input.accessToken } : null,
    );
    job.status = run.ok ? "succeeded" : "failed";
    job.finishedAt = new Date().toISOString();
    job.result = run;
    if (!run.ok) {
      job.error = run.timedOut
        ? `Timeout dopo ${Math.round(JOB_TIMEOUT_MS / 1000)}s.`
        : `upload-card.js è uscito con codice ${run.exitCode ?? "sconosciuto"}.`;
    }
    try {
      await persistJob(job);
    } catch (error) {
      console.error(`[worker] impossibile salvare il job ${job.requestId}: ${error.message}`);
    }
    return run;
  });

  return { job, promise };
}

function parseAppCardInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Il body deve essere un oggetto JSON.");
  }

  const name = readString(body.name, "name", {
    required: true,
    max: APP_NAME_MAX,
  });
  const prompt = readString(body.prompt, "prompt", {
    required: true,
    max: APP_PROMPT_MAX,
  });
  const categoryId = readString(body.categoryId ?? body.category, "categoryId", {
    required: true,
    max: 36,
  });
  if (!UUID_RE.test(categoryId)) {
    throw new HttpError(400, "categoryId deve essere un UUID.");
  }

  const rawRequestId = body.requestId ?? body.request_id;
  const requestId =
    rawRequestId === undefined || rawRequestId === null || rawRequestId === ""
      ? randomUUID()
      : String(rawRequestId).trim();
  if (!JOB_ID_RE.test(requestId)) {
    throw new HttpError(400, "requestId non valido.");
  }

  return { name, prompt, categoryId, requestId };
}

function appJobPayload(job, { duplicate = false } = {}) {
  const status = job.status === "queued" ? "pending" : job.status;
  return {
    ok: job.status !== "failed",
    requestId: job.requestId,
    status,
    ...(job.status === "succeeded" && job.result?.cardId
      ? { cardId: job.result.cardId }
      : {}),
    ...(job.status === "failed"
      ? { error: job.error || "Generazione non riuscita." }
      : {}),
    ...(job.quota ? { quota: job.quota } : {}),
    ...(duplicate ? { duplicate: true } : {}),
  };
}

function activeAppJobForUser(userId) {
  for (const job of jobs.values()) {
    if (job.app && job.userId === userId && isInFlight(job)) return job;
  }
  return null;
}

async function handleAppCreate(req, res) {
  if (!isAuthorized(req)) {
    throw new HttpError(401, "Token worker mancante o non valido.");
  }
  const token = readUserToken(req);
  const user = await verifyAppUser(token);
  const body = await readJson(req);
  const appInput = parseAppCardInput(body);

  // Stesso requestId: restituiamo lo stato esistente senza creare nulla.
  const existing = jobs.get(appInput.requestId);
  if (existing) {
    if (!existing.app || existing.userId !== user.id) {
      throw new HttpError(409, "requestId già utilizzato.");
    }
    const payload = appJobPayload(existing, { duplicate: true });
    const httpStatus =
      existing.status === "succeeded" || existing.status === "failed" ? 200 : 202;
    return send(res, httpStatus, payload);
  }

  await verifyUserCategory(token, appInput.categoryId);

  if (appPendingUsers.has(user.id) || activeAppJobForUser(user.id)) {
    throw new HttpError(
      429,
      "Hai già una card in generazione. Attendi che finisca.",
    );
  }
  if (queueDepth + appQueueReservations >= MAX_QUEUE) {
    throw new HttpError(429, "Coda piena. Riprova tra poco.");
  }

  appPendingUsers.add(user.id);
  appQueueReservations += 1;
  try {
    const quota = await reserveAppQuota(token, appInput.requestId);
    if (!quota.allowed) {
      if (quota.reason === "request_id_expired") {
        return send(res, 409, {
          ok: false,
          error: "Richiesta non più valida. Avvia una nuova generazione.",
          reason: quota.reason,
        });
      }
      return send(res, 429, {
        ok: false,
        error: `Hai raggiunto il limite di ${quota.limit} card per oggi.`,
        limit: quota.limit,
        used: quota.used,
        remaining: 0,
        resetAt: quota.resetAt,
      });
    }

    const input = {
      ...appInput,
      category: appInput.categoryId,
      nameProvided: true,
      additionalInfo: null,
      audioMode: "effects",
      seconds: APP_EFFECT_SECONDS,
      retry: false,
      app: true,
      userId: user.id,
      accessToken: token,
      quota,
    };

    // Lo slot è già stato riservato in appQueueReservations: non ricontrolliamo
    // MAX_QUEUE dopo aver consumato la quota.
    const started = await startJob(input, { queueCap: Infinity });
    if (started.cached) {
      const current = jobs.get(input.requestId);
      if (current) {
        return send(
          res,
          current.status === "succeeded" || current.status === "failed" ? 200 : 202,
          appJobPayload(current, { duplicate: true }),
        );
      }
      return send(res, 502, { ok: false, error: "Job non disponibile." });
    }

    return send(res, 202, {
      ok: true,
      requestId: input.requestId,
      status: "pending",
      quota,
    });
  } finally {
    appPendingUsers.delete(user.id);
    appQueueReservations = Math.max(0, appQueueReservations - 1);
  }
}

async function handleAppStatus(req, res, requestId) {
  if (!isAuthorized(req)) {
    throw new HttpError(401, "Token worker mancante o non valido.");
  }
  if (!JOB_ID_RE.test(requestId)) {
    throw new HttpError(400, "requestId non valido.");
  }

  const token = readUserToken(req);
  const user = await verifyAppUser(token);
  const job = jobs.get(requestId);
  if (!job || !job.app || job.userId !== user.id) {
    throw new HttpError(404, "Job non trovato.");
  }

  return send(res, 200, appJobPayload(job));
}

async function handleAppQuota(req, res) {
  if (!isAuthorized(req)) {
    throw new HttpError(401, "Token worker mancante o non valido.");
  }
  const token = readUserToken(req);
  await verifyAppUser(token);
  const quota = await fetchAppQuota(token);
  return send(res, 200, { ok: true, ...quota });
}

async function handleUpload(req, res) {
  if (!isAuthorized(req)) {
    throw new HttpError(401, "Token mancante o non valido.");
  }

  const body = await readJson(req);
  const input = parseInput(body);
  const started = await startJob(input);

  if (started.cached) {
    return send(res, started.cached.ok ? 200 : 502, started.cached);
  }

  const result = await started.promise;
  return send(res, result.ok ? 200 : 502, {
    ok: result.ok,
    cached: false,
    requestId: input.requestId,
    ...result,
    ...(result.ok ? {} : { error: started.job.error }),
  });
}

async function handleBatch(req, res) {
  if (!isAuthorized(req)) {
    throw new HttpError(401, "Token mancante o non valido.");
  }

  const body = await readJson(req);
  if (!Array.isArray(body.cards) || body.cards.length === 0) {
    throw new HttpError(400, "cards deve essere un array JSON non vuoto.");
  }
  if (body.cards.length > MAX_BATCH) {
    throw new HttpError(400, `cards supera il massimo di ${MAX_BATCH} card per batch.`);
  }

  const rawBatchId = body.batchId ?? body.batch_id;
  const batchId =
    rawBatchId === undefined || rawBatchId === null || String(rawBatchId).trim() === ""
      ? randomUUID()
      : String(rawBatchId).trim();
  if (!JOB_ID_RE.test(batchId)) {
    throw new HttpError(
      400,
      "batchId può contenere solo lettere, numeri, punto, underscore e trattino (max 100).",
    );
  }

  const existing = batches.get(batchId);
  if (existing) {
    if (existing.requestIds.length !== body.cards.length) {
      throw new HttpError(409, "batchId già usato con un numero diverso di card.", {
        batchId,
        total: existing.requestIds.length,
      });
    }
    return send(res, 202, {
      ok: true,
      cached: true,
      batchId,
      total: existing.requestIds.length,
      requestIds: existing.requestIds,
      status: `/batch/${batchId}`,
    });
  }

  // Ogni card passa dalle stesse regole di /upload. Un errore su una card
  // ferma tutto prima di accodare: niente batch a metà.
  const inputs = [];
  const invalid = [];
  body.cards.forEach((card, index) => {
    const payload =
      card && typeof card === "object" && !Array.isArray(card) ? { ...card } : card;
    try {
      // Stessa regola del sottoworkflow n8n: senza prompt si usa il nome.
      if (payload && typeof payload === "object" && !payload.prompt && payload.name) {
        payload.prompt = payload.name;
      }
      inputs.push(
        parseInput({
          ...(payload && typeof payload === "object" ? payload : {}),
          requestId: `${batchId}-${index}`,
        }),
      );
    } catch (error) {
      invalid.push({
        index,
        error: error instanceof HttpError ? error.message : String(error?.message || error),
      });
    }
  });

  if (invalid.length) {
    throw new HttpError(
      400,
      "Una o più card non sono valide: non è stata accodata nessuna.",
      { batchId, cards: invalid },
    );
  }

  if (queueDepth + inputs.length > MAX_BATCH_QUEUE) {
    throw new HttpError(
      429,
      `Coda piena (${MAX_BATCH_QUEUE} job). Riprova più tardi.`,
      { batchId, queueDepth, requested: inputs.length },
    );
  }

  const batch = {
    batchId,
    createdAt: new Date().toISOString(),
    requestIds: inputs.map((input) => input.requestId),
  };
  batches.set(batchId, batch);
  try {
    await persistBatch(batch);
  } catch (error) {
    batches.delete(batchId);
    throw new HttpError(500, `Impossibile salvare il batch: ${error.message}`);
  }

  // Fire and forget: la risposta non aspetta i 30-90 secondi per card.
  // In serie, così l'ordine della coda resta quello dell'array.
  for (const input of inputs) {
    try {
      const started = await startJob(input, { queueCap: Infinity });
      if (started.promise) started.promise.catch(() => {});
    } catch (error) {
      console.error(
        `[worker] batch ${batchId}: job ${input.requestId} non avviato: ${error.message}`,
      );
    }
  }

  return send(res, 202, {
    ok: true,
    cached: false,
    batchId,
    total: inputs.length,
    requestIds: batch.requestIds,
    status: `/batch/${batchId}`,
  });
}

function batchStatus(batchId) {
  const batch = batches.get(batchId);
  if (!batch) {
    throw new HttpError(404, "Batch non trovato.", { batchId });
  }

  const cards = batch.requestIds.map((requestId, index) => {
    const job = jobs.get(requestId);
    const status = job?.status === "queued" ? "pending" : job?.status || "pending";
    const card = { index, requestId, status };
    if (status === "succeeded") card.cardId = job?.result?.cardId ?? null;
    if (status === "failed") card.error = job?.error || "Job fallito.";
    return card;
  });

  const count = (value) => cards.filter((card) => card.status === value).length;
  const succeeded = count("succeeded");
  const failed = count("failed");

  return {
    ok: true,
    batchId,
    createdAt: batch.createdAt,
    total: cards.length,
    succeeded,
    failed,
    running: count("running"),
    pending: count("pending"),
    finished: succeeded + failed === cards.length,
    cards,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      const health = healthPayload();
      return send(res, health.ok ? 200 : 503, health);
    }

    if (req.method === "GET" && url.pathname === "/") {
      return send(res, 200, {
        ok: true,
        service: "soundpad-upload-worker",
        endpoints: [
          "GET /health",
          "POST /upload",
          "POST /batch",
          "GET /batch/<batchId>",
          "POST /app/cards",
          "GET /app/cards/<requestId>",
          "GET /app/quota",
        ],
      });
    }

    if (req.method === "POST" && url.pathname === "/upload") {
      return await handleUpload(req, res);
    }

    if (req.method === "POST" && url.pathname === "/app/cards") {
      return await handleAppCreate(req, res);
    }

    if (req.method === "GET" && url.pathname === "/app/quota") {
      return await handleAppQuota(req, res);
    }

    if (req.method === "GET" && url.pathname.startsWith("/app/cards/")) {
      const requestId = decodeURIComponent(
        url.pathname.slice("/app/cards/".length),
      );
      return await handleAppStatus(req, res, requestId);
    }

    if (req.method === "POST" && url.pathname === "/batch") {
      return await handleBatch(req, res);
    }

    if (req.method === "GET" && url.pathname.startsWith("/batch/")) {
      if (!isAuthorized(req)) {
        throw new HttpError(401, "Token mancante o non valido.");
      }
      const batchId = decodeURIComponent(url.pathname.slice("/batch/".length));
      return send(res, 200, batchStatus(batchId));
    }

    throw new HttpError(404, "Endpoint non trovato.");
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (!(error instanceof HttpError)) {
      console.error(error);
    }
    console.error(
      `[worker] ${status} ${req.method} ${url.pathname}: ${message}`,
    );
    send(res, status, {
      ok: false,
      error: message,
      ...(error?.details ? { details: error.details } : {}),
    });
  }
});

await mkdir(JOBS_DIR, { recursive: true });
await mkdir(BATCHES_DIR, { recursive: true });
await loadJobs();
await loadBatches();

if (!checkFfmpeg()) {
  console.warn("[worker] ffmpeg non trovato: /health sarà 503 e gli upload falliranno.");
}
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_EMAIL || !process.env.SUPABASE_PASSWORD) {
  console.warn(
    "[worker] SUPABASE_URL / SUPABASE_EMAIL / SUPABASE_PASSWORD non tutte impostate: gli upload remoti admin falliranno.",
  );
}
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.warn(
    "[worker] SUPABASE_URL / SUPABASE_ANON_KEY mancanti: gli endpoint /app/* non funzioneranno.",
  );
}

server.listen(PORT, HOST, () => {
  console.log(`[worker] in ascolto su http://${HOST}:${PORT}`);
  console.log(`[worker] script: ${SCRIPT}`);
  console.log(`[worker] data: ${DATA_DIR}`);
});

function shutdown(signal) {
  console.log(`[worker] ${signal}: chiusura...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

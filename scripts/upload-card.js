#!/usr/bin/env node
/**
 * upload-card.js — CLI per gestire e creare card su Supabase
 * con supporto alla generazione AI via prompt (Nano Banana / Google TTS) o da video.
 *
 * Comandi:
 *   cards list        Elenca le card (id, nome, categoria, audio, immagine)
 *   cards add         Crea una card (audio WebM + immagine) da PROMPT o da VIDEO
 *   cards move        Sposta card tra categorie personali o verso una pubblica
 *   cards delete      Elimina una card dal Database e dai bucket Storage
 *   cards video       Crea un video locale da una categoria Supabase
 *   categories list   Elenca le categorie dell'utente (id, icona, nome, n. card)
 *   categories add    Crea una nuova categoria e imposta CAT per i comandi successivi
 *   help              Mostra l'aiuto
 *
 * ── Visualizzazione e Cancellazione Card ──────────────────────────────────────
 *   # Elenca le card di una specifica categoria:
 *   SUPABASE_PASSWORD=*** node upload-card.js cards list --category <uuid_o_nome_categoria>
 *
 *   # Elimina una card per ID (cancella sia DB che Storage):
 *   SUPABASE_PASSWORD=*** node upload-card.js cards delete --id <uuid_card>
 *
 *   # Elimina una card per Nome (con prima verifica via --dry-run):
 *   SUPABASE_PASSWORD=*** node upload-card.js cards delete --name "Leone" --dry-run
 *   SUPABASE_PASSWORD=*** node upload-card.js cards delete --name "Leone"
 *
 * ── Flusso da Prompt (AI + TTS) ───────────────────────────────────────────────
 *   # Genera immagine (Nano Banana / Gemini 3.1 Flash Image) e audio voce TTS:
 *   GEMINI_API_KEY=*** GOOGLE_TTS_API_KEY=*** node upload-card.js cards add \
 *     --prompt "Un leone ruggente nella savana" \
 *     --category <uuid_categoria|nome>
 *
 *   # Modalità musica (Lyria 3.5: brano completo, convertito in WebM).
 *   # Senza --seconds conserva tutta la durata generata da Lyria.
 *   GEMINI_API_KEY=*** node upload-card.js cards add \
 *     --prompt "Una sinfonia allegra di chitarra" \
 *     --audio-mode music \
 *     --category <uuid_categoria|nome>
 *
 *   # Modalità effetti (nome card via Google TTS + ElevenLabs Sound Effects).
 *   GEMINI_API_KEY=*** GOOGLE_TTS_API_KEY=*** ELEVENLABS_API_KEY=*** node upload-card.js cards add \
 *     --name "Tuono" \
 *     --prompt "Un tuono lontano durante un temporale" \
 *     --audio-mode effects \
 *     --seconds 8 \
 *     --category <uuid_categoria|nome>
 *
 * ── Prerequisiti ─────────────────────────────────────────────────────────────
 *   - Node.js 20+
 *   - ffmpeg nel PATH (verifica con `ffmpeg -version`)
 *   - GEMINI_API_KEY (immagini Nano Banana + musica Lyria)
 *   - GOOGLE_TTS_API_KEY (voce Google Cloud Text-to-Speech)
 *   - ELEVENLABS_API_KEY (o ELEVENLABS_TOKEN) per --audio-mode effects
 *   - SUPABASE_EMAIL e SUPABASE_PASSWORD per comandi remoti
 */

import { execSync, spawnSync } from "child_process";
import { randomUUID } from "crypto";
import {
  readFileSync,
  copyFileSync,
  mkdirSync,
  existsSync,
  unlinkSync,
  writeFileSync,
  rmSync,
} from "fs";
import { tmpdir } from "os";
import { createInterface } from "readline/promises";
import { join, extname, dirname, resolve } from "path";
import { fileURLToPath } from "url";
import fetch from "node-fetch";
import dotenv from "dotenv";

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, "..", ".env"), quiet: true });
dotenv.config({ quiet: true });

// Categoria selezionata da create-category: file locale non versionato.
const CATEGORY_STATE_FILE = join(__dirname, "..", ".soundpad-cat.env");
dotenv.config({ path: CATEGORY_STATE_FILE, quiet: true, override: true });

// Categoria pubblica corrente per i comandi con --public.
const PUBLIC_CATEGORY_STATE_FILE = join(__dirname, "..", ".soundpad-public-cat.env");
dotenv.config({ path: PUBLIC_CATEGORY_STATE_FILE, quiet: true, override: true });

function selectedCategoryRef(flags) {
  if (flags.public) {
    return flagValue(flags, "category") || process.env.PUBLIC_CAT || null;
  }
  return flagValue(flags, "category") || process.env.CAT || null;
}

// ── Config Supabase ───────────────────────────────────────────────────────────
const SUPABASE_URL = process.env.SUPABASE_URL || "https://lkvurqiojgabbztkfjeo.supabase.co";
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImxrdnVycWlvamdhYmJ6dGtmamVvIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NTg5NzQyOTYsImV4cCI6MjA3NDU1MDI5Nn0.kI3-oq8WDi7WknWrPLejeLetmnXo0G-TMmKT3cDY-OE";
const EMAIL = process.env.SUPABASE_EMAIL;
const PASSWORD = process.env.SUPABASE_PASSWORD;
// Token di un singolo utente, iniettato dal worker per i job dell'app.
// Non viene mai scritto su disco né passato come argomento del processo.
const ACCESS_TOKEN = cleanCredential(process.env.SUPABASE_ACCESS_TOKEN);
// Solo per creare/eliminare contenuti pubblici: non va mai nel build frontend.
const SERVICE_ROLE_KEY = cleanCredential(process.env.SUPABASE_SERVICE_ROLE_KEY);

// ── Constants ─────────────────────────────────────────────────────────────────
const DEFAULT_EMOJI = "📁";
const IMAGE_SIZE = 1024;
const SAMPLE_RATE = 44100;
const LYRIA_MODEL = "lyria-3.5";
// Nano Banana = famiglia Gemini Flash Image, il modello Google dedicato alla
// generazione e modifica di immagini.
const NANO_BANANA_MODEL = "gemini-3.1-flash-image";
const ELEVENLABS_SFX_ENDPOINT = "https://api.elevenlabs.io/v1/sound-generation";
const ELEVENLABS_SFX_MODEL = "eleven_text_to_sound_v3";
const ELEVENLABS_SFX_OUTPUT_FORMAT = "mp3_44100_128";
const ELEVENLABS_SFX_MIN_SECONDS = 0.5;
const ELEVENLABS_SFX_MAX_SECONDS = 30;
// Limite documentato da ElevenLabs per il testo di sound-generation.
const ELEVENLABS_SFX_MAX_TEXT_CHARS = 450;
const ELEVENLABS_SFX_TIMEOUT_MS = 240000;
const GOOGLE_TTS_ENDPOINT = "https://texttospeech.googleapis.com/v1/text:synthesize";
const GOOGLE_TTS_TIMEOUT_MS = 120000;
const GOOGLE_TTS_DEFAULT_LANGUAGE = "it-IT";
// Variazioni casuali per dare un mix di voci/intonazioni a ogni card.
const GOOGLE_TTS_RANDOM_PITCH_RANGE = 2; // semitoni: -2 .. +2
const GOOGLE_TTS_RANDOM_RATE_MIN = 0.92;
const GOOGLE_TTS_RANDOM_RATE_MAX = 1.08;
const DEFAULT_VIDEO_SIZE = "1080x1080";
const DEFAULT_VIDEO_FPS = 30;
const IMAGE_CONTENT_TYPES = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};
const SAFE_STORAGE_PATH = /^[-A-Za-z0-9_./]+$/;
const SENSITIVE_LOG_KEYS = new Set([
  "elevenlabs-key",
  "elevenlabs-token",
  "effects-key",
  "google-tts-key",
  "tts-key",
  "token",
  "password",
  "authorization",
]);

// Log diagnostici su stderr: non corrompono l'output JSON/comandi su stdout.
function redactUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    for (const key of ["key", "api_key", "apikey", "token"]) {
      if (url.searchParams.has(key)) url.searchParams.set(key, "[REDACTED]");
    }
    return url.toString();
  } catch {
    return String(rawUrl).replace(
      /([?&](?:key|api_key|apikey|token)=)[^&]+/gi,
      "$1[REDACTED]"
    );
  }
}

function redactForLog(value, seen = new WeakSet()) {
  if (Buffer.isBuffer(value)) return `<binary ${value.length} bytes>`;
  if (Array.isArray(value)) return value.map((item) => redactForLog(item, seen));
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        SENSITIVE_LOG_KEYS.has(key) ? "[REDACTED]" : redactForLog(item, seen),
      ])
    );
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") {
        return redactForLog(parsed, seen);
      }
    } catch {
      // Non è JSON: viene mostrato come testo.
    }
    if (value.length > 4000) {
      return `${value.slice(0, 4000)}… (${value.length} caratteri)`;
    }
  }
  return value;
}

function logParams(label, params) {
  console.error(label);
  console.error(JSON.stringify(redactForLog(params), null, 2));
}

// ── Autenticazione Google ─────────────────────────────────────────────────────
// Le API key di AI Studio (auth key "AQ.") viaggiano nell'header x-goog-api-key.
// Nessun supporto a token OAuth.
function cleanCredential(value) {
  return typeof value === "string" ? value.trim() : value;
}

function googleAuthHeaders(apiKey) {
  return { "x-goog-api-key": apiKey };
}

function parseFlags(tokens) {
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith("--")) continue;
    const separator = token.indexOf("=");
    if (separator !== -1) {
      flags[token.slice(2, separator)] = token.slice(separator + 1);
      continue;
    }
    const key = token.slice(2);
    const next = tokens[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function flagValue(flags, key) {
  const value = flags[key];
  return value === true || value === undefined ? null : value;
}

function slugify(name) {
  return name
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_]/g, "");
}

const RESERVED_PUBLIC_SLUGS = new Set([
  "home",
  "random",
  "stories",
  "gameshub",
  "band",
  "ascolta",
  "calma",
  "info",
  "category",
  "animals",
  "work",
  "people",
  "vehicles",
  "games",
  "music",
  "sentences",
  "instruments",
]);

function normalizePublicSlug(value) {
  const slug = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) throw new Error("--slug non contiene caratteri utilizzabili.");
  if (RESERVED_PUBLIC_SLUGS.has(slug)) {
    throw new Error(`--slug "${slug}" è riservato da una rotta dell'app.`);
  }
  return slug;
}

function parseSortOrder(value) {
  if (value === null || value === undefined || value === "") return 0;
  const number = Number(value);
  if (!Number.isInteger(number)) {
    throw new Error(`--sort-order non valido: ${value} (intero)`);
  }
  return number;
}

function optionalNumber(value) {
  if (value === undefined || value === null || value === "" || value === true) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseUploadArgs(flags) {
  const prompt = flagValue(flags, "prompt") || flagValue(flags, "text");
  const additionalInfo =
    flagValue(flags, "additional-info") ||
    flagValue(flags, "info") ||
    flagValue(flags, "additional") ||
    flagValue(flags, "context");

  const rawName = flagValue(flags, "name");
  const name = rawName || (prompt ? prompt.slice(0, 35).trim() : null);

  const basePrompt = prompt || name;
  const fullPrompt = basePrompt
    ? additionalInfo
      ? `${basePrompt}. ${additionalInfo}`
      : basePrompt
    : null;

  const rawAudioMode = (flagValue(flags, "audio-mode") || flagValue(flags, "audio-type") || "voice").toLowerCase().trim();
  const audioMode = rawAudioMode.includes("music")
    ? "music"
    : rawAudioMode.includes("effect") || rawAudioMode === "sfx"
      ? "effects"
      : "voice";
  const musicModel = flagValue(flags, "music-model") || flagValue(flags, "lyria-model") || LYRIA_MODEL;
  const rawSeconds = flagValue(flags, "seconds");
  const seconds = rawSeconds === null ? null : Number(rawSeconds);

  const geminiApiKey = cleanCredential(process.env.GEMINI_API_KEY);

  const ttsApiKey = cleanCredential(
    flagValue(flags, "google-tts-key") ||
      flagValue(flags, "tts-key") ||
      process.env.GOOGLE_TTS_API_KEY
  );
  const ttsVoice =
    flagValue(flags, "voice") || process.env.GOOGLE_TTS_VOICE || null;
  const ttsLanguage =
    flagValue(flags, "lang") ||
    process.env.GOOGLE_TTS_LANGUAGE_CODE ||
    GOOGLE_TTS_DEFAULT_LANGUAGE;
  const ttsPitch = optionalNumber(
    flagValue(flags, "pitch") ?? process.env.GOOGLE_TTS_PITCH
  );
  const ttsSpeakingRate = optionalNumber(
    flagValue(flags, "speaking-rate") ??
      flagValue(flags, "rate") ??
      process.env.GOOGLE_TTS_SPEAKING_RATE
  );

  const elevenLabsApiKey = cleanCredential(
    flagValue(flags, "elevenlabs-key") ||
      flagValue(flags, "elevenlabs-token") ||
      flagValue(flags, "effects-key") ||
      process.env.ELEVENLABS_API_KEY ||
      process.env.ELEVENLABS_TOKEN
  );

  return {
    public: Boolean(flags.public),
    prompt,
    additionalInfo,
    fullPrompt,
    audioMode,
    musicModel,
    seconds,
    geminiApiKey,
    ttsApiKey,
    ttsVoice,
    ttsLanguage,
    ttsPitch,
    ttsSpeakingRate,
    elevenLabsApiKey,
    input: flagValue(flags, "input"),
    start: parseFloat(flagValue(flags, "start")),
    end: parseFloat(flagValue(flags, "end")),
    image: flagValue(flags, "image"),
    name,
    // Testo pronunciato in modalità voice: il nome esplicito della card se c'è,
    // altrimenti il prompt (comportamento storico per le chiamate senza --name).
    speechText: rawName || prompt || name,
    category: selectedCategoryRef(flags),
  };
}

// ── Generazione Audio Google Cloud TTS (Voice Mode / Nome card) ───────────────
const TTS_VOICES = {
  FEMALE: [
    "it-IT-Neural2-A",
    "it-IT-Neural2-E",
    "it-IT-Wavenet-A",
    "it-IT-Wavenet-D",
    "it-IT-Standard-A",
    "it-IT-Standard-D",
    "it-IT-Journey-F",
  ],
  MALE: [
    "it-IT-Neural2-C",
    "it-IT-Wavenet-B",
    "it-IT-Wavenet-C",
    "it-IT-Standard-B",
    "it-IT-Standard-C",
    "it-IT-Journey-D",
  ],
};

// Senza un nome esplicito pesca una voce italiana a caso, alternando anche
// maschile/femminile, così ogni card ha un timbro leggermente diverso.
function pickTtsVoice(voice) {
  const requested =
    voice && voice !== true ? String(voice).trim() : "";
  const gender = requested.toUpperCase();

  if (!requested) {
    const randomGender = Math.random() < 0.5 ? "FEMALE" : "MALE";
    const pool = TTS_VOICES[randomGender];
    return {
      name: pool[Math.floor(Math.random() * pool.length)],
      gender: randomGender,
    };
  }

  if (gender === "FEMALE" || gender === "MALE") {
    const pool = TTS_VOICES[gender];
    return {
      name: pool[Math.floor(Math.random() * pool.length)],
      gender,
    };
  }

  return { name: requested, gender: null };
}

function randomTtsPitch() {
  const range = GOOGLE_TTS_RANDOM_PITCH_RANGE;
  return Number((Math.random() * range * 2 - range).toFixed(2));
}

function randomTtsSpeakingRate() {
  const min = GOOGLE_TTS_RANDOM_RATE_MIN;
  const max = GOOGLE_TTS_RANDOM_RATE_MAX;
  return Number((Math.random() * (max - min) + min).toFixed(2));
}

function audioExtensionFromResponse(contentType, buffer) {
  const type = String(contentType || "").toLowerCase();
  if (type.includes("wav") || type.includes("wave")) return "wav";
  if (type.includes("mpeg") || type.includes("mp3")) return "mp3";
  if (type.includes("ogg") || type.includes("opus")) return "ogg";
  if (type.includes("webm")) return "webm";
  if (type.includes("mp4") || type.includes("m4a") || type.includes("aac")) return "m4a";

  // Fallback sul magic number quando il server non dichiara il tipo.
  const header = buffer.subarray(0, 4).toString("latin1");
  if (header === "RIFF") return "wav";
  if (header === "OggS") return "ogg";
  return "mp3";
}

async function synthesizeTtsFile(text, options = {}) {
  const {
    dir = tmpdir(),
    label = "TTS",
    apiKey = cleanCredential(process.env.GOOGLE_TTS_API_KEY),
    voice = null,
    languageCode = GOOGLE_TTS_DEFAULT_LANGUAGE,
    pitch = null,
    speakingRate = null,
  } = options;
  const spokenText = String(text || "").trim();
  if (!spokenText) {
    throw new Error("Testo mancante per la sintesi vocale Google TTS.");
  }
  if (!apiKey) {
    throw new Error(
      "GOOGLE_TTS_API_KEY mancante per la sintesi vocale. " +
        "Impostala nell'ambiente o passa --google-tts-key <key>."
    );
  }

  const selected = pickTtsVoice(voice);
  const isJourney = selected.name.includes("Journey");
  const selectedPitch = pitch === null ? randomTtsPitch() : pitch;
  const selectedRate =
    speakingRate === null ? randomTtsSpeakingRate() : speakingRate;
  if (!Number.isFinite(selectedPitch) || selectedPitch < -20 || selectedPitch > 20) {
    throw new Error("Il pitch Google TTS deve essere tra -20 e 20 semitoni.");
  }
  if (!Number.isFinite(selectedRate) || selectedRate < 0.25 || selectedRate > 4) {
    throw new Error("Lo speaking rate Google TTS deve essere tra 0.25 e 4.");
  }

  const audioConfig = { audioEncoding: "MP3" };
  // Le voci Journey non accettano pitch/speakingRate personalizzati.
  if (!isJourney) {
    audioConfig.pitch = selectedPitch;
    audioConfig.speakingRate = selectedRate;
  }

  const ttsBody = {
    input: { text: spokenText },
    voice: {
      languageCode,
      name: selected.name,
      ...(selected.gender ? { ssmlGender: selected.gender } : {}),
    },
    audioConfig,
  };

  console.log(
    `🗣️  ${label}: Google TTS voce=${selected.name}` +
      `${selected.gender ? ` (${selected.gender})` : ""}` +
      `${isJourney ? " [pitch/rate predefiniti]" : `, pitch=${selectedPitch}, rate=${selectedRate}`}`
  );
  console.error(`🌐 POST ${GOOGLE_TTS_ENDPOINT}`);
  logParams("   Parametri Google TTS:", ttsBody);

  let response;
  try {
    response = await fetch(GOOGLE_TTS_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...googleAuthHeaders(apiKey),
      },
      body: JSON.stringify(ttsBody),
      signal: AbortSignal.timeout(GOOGLE_TTS_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Google TTS non raggiungibile: ${err.message}`);
  }
  console.error(`   ← HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`);

  if (!response.ok) {
    const errText = await response.text();
    const hint =
      response.status === 401 ||
      response.status === 403 ||
      (response.status === 400 && /api key/i.test(errText))
        ? "\nSuggerimento: verifica che GOOGLE_TTS_API_KEY sia valida e che " +
          "Cloud Text-to-Speech sia abilitato nel progetto Google Cloud."
        : "";
    throw new Error(`Google TTS fallito (${response.status}): ${errText}${hint}`);
  }

  const data = await response.json();
  if (!data.audioContent) {
    throw new Error("Risposta Google TTS priva di audioContent.");
  }
  const audioBuffer = Buffer.from(data.audioContent, "base64");
  logParams("   Risposta Google TTS:", {
    audioBytes: audioBuffer.length,
  });

  const tmpAudio = join(
    dir,
    `tts-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`
  );
  writeFileSync(tmpAudio, audioBuffer);
  return tmpAudio;
}

// Concatena più file audio in un unico WebM. Ogni voce può avere il proprio
// taglio (`seconds`), così in modalità effects il limite vale solo per l'effetto.
function concatAudioFilesToWebm(entries, label = "audio") {
  if (entries.length === 0) {
    throw new Error("Nessun file audio da concatenare.");
  }

  const tmpWebm = join(
    tmpdir(),
    `card-audio-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.webm`
  );
  const inputs = entries.map((entry) => `-i "${entry.path}"`).join(" ");
  const chains = entries.map((entry, index) => {
    const trim =
      Number.isFinite(entry.seconds) && entry.seconds > 0
        ? `atrim=duration=${entry.seconds},asetpts=PTS-STARTPTS,`
        : "";
    return (
      `[${index}:a]${trim}aresample=44100:async=1,` +
      `aformat=sample_fmts=fltp:channel_layouts=stereo[a${index}]`
    );
  });
  const concatInputs = entries.map((_, index) => `[a${index}]`).join("");
  const filter =
    `${chains.join(";")};${concatInputs}concat=n=${entries.length}:v=0:a=1[aout]`;
  const concatCommand =
    `ffmpeg -y ${inputs} -filter_complex "${filter}" -map "[aout]" ` +
    `-map_metadata -1 -c:a libopus -b:a 64k "${tmpWebm}"`;

  console.log(`ffmpeg: unisco ${entries.length} audio in WebM (libopus) per ${label}...`);
  console.error(`   Comando: ${concatCommand}`);
  try {
    execSync(concatCommand, { stdio: "pipe" });
    return tmpWebm;
  } catch (err) {
    try { unlinkSync(tmpWebm); } catch {}
    throw err;
  }
}

async function generateTtsAudio(text, options = {}) {
  const tmpAudio = await synthesizeTtsFile(text, options);
  const tmpWebm = join(
    tmpdir(),
    `card-voice-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.webm`
  );
  const convertCommand =
    `ffmpeg -y -i "${tmpAudio}" -vn -map 0:a:0 -map_metadata -1 ` +
    `-c:a libopus -b:a 64k "${tmpWebm}"`;
  console.log(`ffmpeg: converto il TTS in WebM (libopus)...`);
  console.error(`   Comando: ${convertCommand}`);
  try {
    execSync(convertCommand, { stdio: "pipe" });
    return tmpWebm;
  } catch (err) {
    try { unlinkSync(tmpWebm); } catch {}
    throw err;
  } finally {
    try { unlinkSync(tmpAudio); } catch {}
  }
}

// ── Generazione Audio Musica (Google Lyria 3.5 Music Generation) ───────────────
function extractLyriaOutput(interaction) {
  let audio = interaction.output_audio?.data ? interaction.output_audio : null;
  const textBlocks = [];

  // Fallback documentato per le risposte con testo e audio interallacciati.
  // Come output_audio, conserva l'ultimo blocco audio generato.
  for (const step of interaction.steps || []) {
    if (step.type !== "model_output") continue;
    for (const block of step.content || []) {
      if (block.type === "audio" && block.data) {
        audio = block;
      } else if (block.type === "text" && block.text) {
        textBlocks.push(block.text);
      }
    }
  }

  return {
    audioBase64: audio?.data || null,
    mimeType: audio?.mime_type || "audio/mp3",
    text: interaction.output_text || textBlocks.join("\n"),
  };
}

function convertAudioToWebm(audioBase64, mimeType, seconds = null, source = "AI") {
  const extension = mimeType.includes("wav") ? "wav" : "mp3";
  const id = `${process.pid}-${Date.now()}`;
  const tmpAudio = join(tmpdir(), `audio-${id}.${extension}`);
  const tmpWebm = join(tmpdir(), `card-audio-${id}.webm`);
  const durationLimit = Number.isFinite(seconds) && seconds > 0
    ? `-af "atrim=duration=${seconds},asetpts=PTS-STARTPTS" -t ${seconds} `
    : "";

  writeFileSync(tmpAudio, Buffer.from(audioBase64, "base64"));
  try {
    // Con --seconds taglia i campioni reali e il container; senza il flag
    // converte l'intero audio restituito dal servizio senza rimuovere nulla.
    const limitLabel = durationLimit ? `, massimo ${seconds} secondi` : ", senza taglio";
    const convertCommand =
      `ffmpeg -y -i "${tmpAudio}" -vn -map 0:a:0 -map_metadata -1 ` +
      `${durationLimit}-c:a libopus -b:a 64k "${tmpWebm}"`;
    console.log(
      `ffmpeg: converto l'audio ${extension.toUpperCase()} generato da ${source} in WebM (libopus)${limitLabel}...`
    );
    console.error(`   Comando: ${convertCommand}`);
    execSync(convertCommand, { stdio: "pipe" });
    return tmpWebm;
  } catch (err) {
    try { unlinkSync(tmpWebm); } catch {}
    throw err;
  } finally {
    try { unlinkSync(tmpAudio); } catch {}
  }
}

async function generateGoogleMusic(prompt, apiKey, seconds = null) {
  if (!apiKey) {
    throw new Error("API Key Google mancante per la generazione musica con Lyria.");
  }
  const hasDurationLimit = seconds !== null && seconds !== undefined;
  if (hasDurationLimit && (!Number.isFinite(seconds) || seconds <= 0)) {
    throw new Error("--seconds deve essere un numero maggiore di 0.");
  }

  const musicPrompt = hasDurationLimit
    ? `${prompt}\n\nDurata del brano: circa ${seconds} secondi.`
    : prompt;
  const durationLabel = hasDurationLimit ? `, ${seconds} secondi richiesti` : ", durata libera";
  console.log(`🎵 Google Lyria AI: genero musica con il modello "${LYRIA_MODEL}" per "${prompt}"${durationLabel}...`);
  const lyriaRequest = {
    model: LYRIA_MODEL,
    input: musicPrompt,
  };
  console.error("🌐 POST Interactions API (Lyria)");
  logParams("   Parametri Lyria:", lyriaRequest);

  let interaction;
  try {
    const { GoogleGenAI } = await import("@google/genai");
    const client = new GoogleGenAI({ apiKey });
    interaction = await client.interactions.create(lyriaRequest);
    console.error(`   ← Interaction completata: ${interaction.status || "stato sconosciuto"}`);
  } catch (err) {
    throw new Error(`Generazione musica con Google Lyria (${LYRIA_MODEL}) fallita: ${err.message}`);
  }

  const { audioBase64, mimeType, text } = extractLyriaOutput(interaction);
  logParams("   Risposta Lyria:", {
    id: interaction.id || null,
    model: interaction.model || LYRIA_MODEL,
    status: interaction.status || null,
    audioMimeType: audioBase64 ? mimeType : null,
    audioBytes: audioBase64 ? Buffer.byteLength(audioBase64, "base64") : 0,
    text: text || null,
    usage: interaction.usage || null,
  });
  if (text) {
    console.log(`📝 Dettagli / Lyrics da Lyria:\n${text}`);
  }
  if (!audioBase64) {
    const status = interaction.status ? ` Stato risposta: ${interaction.status}.` : "";
    throw new Error(`Lyria (${LYRIA_MODEL}) non ha restituito audio.${status}`);
  }

  return convertAudioToWebm(audioBase64, mimeType, seconds, "Lyria");
}

// ── Generazione Effetti (ElevenLabs Sound Effects) ────────────────────────────
// ElevenLabs rifiuta i testi oltre 450 caratteri. Tagliamo solo il testo
// dell'effetto, sul confine di una parola; il prompt dell'immagine resta intero.
function truncateAtWordBoundary(text, maxChars) {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  if (/\s/.test(text.charAt(maxChars))) return slice.trimEnd();
  const lastWhitespace = slice.search(/\s\S*$/);
  if (lastWhitespace > maxChars * 0.6) {
    return slice.slice(0, lastWhitespace).trimEnd();
  }
  return slice.trimEnd();
}

async function synthesizeElevenLabsSoundEffect(prompt, apiKey, seconds = null) {
  if (!apiKey) {
    throw new Error("API Key ElevenLabs mancante per la generazione effetti.");
  }
  const hasDuration = seconds !== null && seconds !== undefined;
  if (
    hasDuration &&
    (!Number.isFinite(seconds) ||
      seconds < ELEVENLABS_SFX_MIN_SECONDS ||
      seconds > ELEVENLABS_SFX_MAX_SECONDS)
  ) {
    throw new Error(
      `--seconds per ElevenLabs deve essere tra ${ELEVENLABS_SFX_MIN_SECONDS} e ` +
        `${ELEVENLABS_SFX_MAX_SECONDS} secondi.`
    );
  }

  // La durata viene inviata solo come parametro dedicato dell'API.
  // Il testo dell'effetto viene limitato: il prompt completo resta invece
  // disponibile per la generazione dell'immagine.
  const fullText = String(prompt ?? "");
  const text = truncateAtWordBoundary(fullText, ELEVENLABS_SFX_MAX_TEXT_CHARS);
  if (text.length < fullText.length) {
    console.warn(
      `⚠️  Prompt effetti troppo lungo per ElevenLabs ` +
        `(${fullText.length} caratteri, max ${ELEVENLABS_SFX_MAX_TEXT_CHARS}): ` +
        `troncato a ${text.length}.`
    );
  }
  const requestBody = {
    text,
    model_id: ELEVENLABS_SFX_MODEL,
    prompt_influence: 0.3,
  };
  if (hasDuration) requestBody.duration_seconds = seconds;

  const url = `${ELEVENLABS_SFX_ENDPOINT}?output_format=${ELEVENLABS_SFX_OUTPUT_FORMAT}`;
  const durationLabel = hasDuration ? `${seconds} secondi` : "automatica";
  console.log(`🔊 ElevenLabs Sound Effects: genero l'effetto (${durationLabel})...`);
  console.error(`🌐 POST ${ELEVENLABS_SFX_ENDPOINT}?output_format=${ELEVENLABS_SFX_OUTPUT_FORMAT}`);
  logParams("   Parametri ElevenLabs:", requestBody);

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(ELEVENLABS_SFX_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Richiesta ElevenLabs fallita: ${err.message}`);
  }
  console.error(`   ← HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`);

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`ElevenLabs Sound Effects fallito (${response.status}): ${errText}`);
  }

  const contentType = response.headers.get("content-type") || "audio/mpeg";
  const audioBuffer = Buffer.from(await response.arrayBuffer());
  if (audioBuffer.length === 0) {
    throw new Error("ElevenLabs non ha restituito audio.");
  }
  logParams("   Risposta ElevenLabs:", {
    contentType,
    audioBytes: audioBuffer.length,
    requestedDurationSeconds: hasDuration ? seconds : null,
  });

  const extension = audioExtensionFromResponse(contentType, audioBuffer);
  const tmpAudio = join(
    tmpdir(),
    `elevenlabs-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${extension}`
  );
  writeFileSync(tmpAudio, audioBuffer);
  return tmpAudio;
}

// ── Generazione Immagine Google AI (Nano Banana) ──────────────────────────────
function cropAndResizeSquare(inputImgPath) {
  const tmpSquare = join(tmpdir(), `card-img-square-${Date.now()}.jpg`);
  const cropCommand =
    `ffmpeg -y -i "${inputImgPath}" -q:v 2 ` +
    `-vf "scale=${IMAGE_SIZE}:${IMAGE_SIZE}:force_original_aspect_ratio=increase:flags=lanczos,crop=${IMAGE_SIZE}:${IMAGE_SIZE}" "${tmpSquare}"`;
  console.log(`ffmpeg: ridimensiono e ritaglio l'immagine in ${IMAGE_SIZE}x${IMAGE_SIZE}...`);
  console.error(`   Comando: ${cropCommand}`);
  execSync(cropCommand, { stdio: "pipe" });
  try { unlinkSync(inputImgPath); } catch {}
  return tmpSquare;
}

function saveGeneratedImage(imageBase64, mimeType = null) {
  const extension = mimeType?.includes("png")
    ? "png"
    : mimeType?.includes("webp")
      ? "webp"
      : "jpg";
  const tmpImg = join(tmpdir(), `card-gen-${Date.now()}.${extension}`);
  writeFileSync(tmpImg, Buffer.from(imageBase64, "base64"));
  return cropAndResizeSquare(tmpImg);
}

async function generateGoogleImage(prompt, apiKey) {
  console.log(
    `🍌 Nano Banana (${NANO_BANANA_MODEL}): genero l'immagine per "${prompt}"...`
  );
  const imagePrompt =
    `A cute, colorful children's illustration for an AAC card: ${prompt}. ` +
    "Clean background, bright friendly style, no text.";

  // 1. SDK @google/genai (percorso principale)
  try {
    const { GoogleGenAI } = await import("@google/genai");
    const ai = new GoogleGenAI({ apiKey });
    const imageRequest = {
      model: NANO_BANANA_MODEL,
      contents: imagePrompt,
      config: {
        imageConfig: {
          aspectRatio: "1:1",
        },
      },
    };
    console.error("🌐 POST generateContent (Nano Banana SDK)");
    logParams("   Parametri immagine:", imageRequest);

    const response = await ai.models.generateContent(imageRequest);

    const candidate = response.candidates?.[0];
    console.error(`   ← Candidati immagine: ${response.candidates?.length || 0}`);
    if (candidate?.content?.parts) {
      for (const part of candidate.content.parts) {
        if (part.inlineData && part.inlineData.data) {
          const imgBuf = Buffer.from(part.inlineData.data, "base64");
          logParams("   Risposta immagine:", {
            mimeType: part.inlineData.mimeType || null,
            imageBytes: imgBuf.length,
          });
          return saveGeneratedImage(
            part.inlineData.data,
            part.inlineData.mimeType
          );
        }
      }
    }
    console.warn(
      "Avviso SDK Nano Banana: nessuna immagine nella risposta. Tento via REST..."
    );
  } catch (err) {
    console.warn(
      `Avviso SDK Nano Banana: ${err.message}. Tento via REST...`
    );
  }

  // 2. Fallback REST sullo stesso modello Nano Banana
  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${NANO_BANANA_MODEL}:generateContent`;
  const body = {
    contents: [{ role: "user", parts: [{ text: imagePrompt }] }],
    generationConfig: {
      responseModalities: ["IMAGE"],
      imageConfig: {
        aspectRatio: "1:1",
      },
    },
  };
  console.error(`🌐 POST ${endpoint}`);
  logParams("   Parametri Nano Banana:", body);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...googleAuthHeaders(apiKey),
    },
    body: JSON.stringify(body),
  });
  console.error(`   ← HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`);

  if (!response.ok) {
    const errText = await response.text();
    const hint = response.status === 401
      ? "\nSuggerimento: verifica che GEMINI_API_KEY sia una API key completa " +
        "di AI Studio (AQ.…) abilitata alla Generative Language API."
      : "";
    throw new Error(`Nano Banana Fallito (${response.status}): ${errText}${hint}`);
  }

  const data = await response.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  const imagePart = parts.find((part) => part.inlineData?.data);
  if (!imagePart) {
    throw new Error("Immagine non restituita da Nano Banana.");
  }
  logParams("   Risposta Nano Banana:", {
    candidates: data.candidates?.length || 0,
    mimeType: imagePart.inlineData.mimeType || null,
    imageBytes: Buffer.byteLength(imagePart.inlineData.data, "base64"),
  });

  return saveGeneratedImage(
    imagePart.inlineData.data,
    imagePart.inlineData.mimeType
  );
}

// ── ffmpeg Clip Helper (da video) ─────────────────────────────────────────────
function trimToWebm(input, start, end) {
  const duration = end - start;
  const tmp = join(tmpdir(), `card-${Date.now()}.webm`);
  const trimCommand =
    `ffmpeg -y -i "${input}" -ss ${start} -t ${duration} -vn -c:a libopus -b:a 64k "${tmp}"`;
  console.log(`ffmpeg: taglio ${start}s → ${end}s (${duration}s) e converto in webm...`);
  console.error(`   Comando: ${trimCommand}`);
  execSync(trimCommand, { stdio: "inherit" });
  return tmp;
}

const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov", "m4v", "mkv", "avi", "ogv"]);

function isVideoFile(input) {
  return VIDEO_EXTENSIONS.has(extname(input).replace(".", "").toLowerCase());
}

function extractMidFrame(input, start, end) {
  const time = ((start + end) / 2).toFixed(2);
  const tmp = join(tmpdir(), `card-frame-${Date.now()}.jpg`);
  const frameCommand =
    `ffmpeg -y -ss ${time} -i "${input}" -frames:v 1 -update 1 -q:v 2 ` +
    `-vf "scale=${IMAGE_SIZE}:${IMAGE_SIZE}:force_original_aspect_ratio=increase:flags=lanczos,crop=${IMAGE_SIZE}:${IMAGE_SIZE}" "${tmp}"`;
  console.log(
    `ffmpeg: estraggo il fotogramma centrale a ${time}s e lo ritaglio ${IMAGE_SIZE}x${IMAGE_SIZE}...`
  );
  console.error(`   Comando: ${frameCommand}`);
  execSync(frameCommand, { stdio: "inherit" });
  return tmp;
}

// ── Supabase helpers ──────────────────────────────────────────────────────────
const REQUEST_TIMEOUT_MS = 20000;

class HttpError extends Error {
  constructor(status, data, url) {
    super(`HTTP ${status} su ${url}`);
    this.status = status;
    this.data = data;
  }

  reason() {
    const data = this.data;
    if (typeof data === "string") return data;
    if (!data) return "(risposta vuota)";
    return (
      data.msg ||
      data.error_description ||
      data.message ||
      data.error_code ||
      JSON.stringify(data)
    );
  }
}

async function request(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const method = (options.method || "GET").toUpperCase();
  const safeUrl = redactUrl(url);
  let res;
  let text;
  console.error(`🌐 ${method} ${safeUrl}`);
  if (options.body !== undefined) {
    logParams("   Parametri richiesta:", options.body);
  }
  try {
    res = await fetch(url, { ...options, signal: controller.signal });
    text = await res.text();
    console.error(`   ← HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`);
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error(`Timeout dopo ${REQUEST_TIMEOUT_MS / 1000}s: ${safeUrl}`);
    }
    throw new Error(`Richiesta fallita (${safeUrl}): ${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!res.ok) throw new HttpError(res.status, data, url);
  return data;
}

function authHeaders(token) {
  const isServiceRole = Boolean(SERVICE_ROLE_KEY) && token === SERVICE_ROLE_KEY;
  return {
    apikey: isServiceRole ? SERVICE_ROLE_KEY : SUPABASE_ANON_KEY,
    Authorization: `Bearer ${token}`,
  };
}

function requireServiceRole() {
  if (!SERVICE_ROLE_KEY) {
    throw new Error(
      "SUPABASE_SERVICE_ROLE_KEY mancante: serve per creare/eliminare contenuti pubblici. " +
        "Passala solo nell'ambiente della shell, mai in .env o nel browser."
    );
  }
  return SERVICE_ROLE_KEY;
}

async function login() {
  try {
    const data = await request(
      `${SUPABASE_URL}/auth/v1/token?grant_type=password`,
      {
        method: "POST",
        headers: { apikey: SUPABASE_ANON_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
      }
    );
    return { token: data.access_token, userId: data.user.id };
  } catch (err) {
    if (err instanceof HttpError) {
      throw new Error(`Login fallito: ${err.reason()}`);
    }
    throw err;
  }
}

async function connect() {
  // Modalità usata dal worker per i job dell'app: il token è già stato
  // verificato dal worker, ma lo riverifichiamo qui prima di spendere crediti
  // AI e ricaviamo l'user id direttamente da Supabase.
  if (ACCESS_TOKEN) {
    console.error("Verifica del token utente Supabase...");
    try {
      const data = await request(`${SUPABASE_URL}/auth/v1/user`, {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${ACCESS_TOKEN}`,
        },
      });
      if (!data?.id) throw new Error("risposta senza user id");
      console.error(`Token valido. User ID: ${data.id}`);
      return { token: ACCESS_TOKEN, userId: data.id };
    } catch (err) {
      if (err instanceof HttpError) {
        throw new Error(`Token utente non valido o scaduto: ${err.reason()}`);
      }
      throw err;
    }
  }

  if (!EMAIL) {
    throw new Error(
      "Imposta la variabile d'ambiente SUPABASE_EMAIL (email dell'account Supabase)."
    );
  }
  if (!PASSWORD) {
    throw new Error(
      `Imposta la variabile d'ambiente SUPABASE_PASSWORD (password dell'account ${EMAIL}).`
    );
  }
  console.error(`Login come ${EMAIL}...`);
  const { token, userId } = await login();
  console.error(`Loggato. User ID: ${userId}`);
  return { token, userId };
}

async function apiGet(token, path) {
  try {
    return await request(`${SUPABASE_URL}/rest/v1/${path}`, {
      headers: authHeaders(token),
    });
  } catch (err) {
    if (err instanceof HttpError) {
      throw new Error(`GET ${path} fallito: ${err.reason()}`);
    }
    throw err;
  }
}

// I contenuti pubblici sono leggibili con la sola anon key, senza login utente.
async function apiGetPublic(path) {
  try {
    return await request(`${SUPABASE_URL}/rest/v1/${path}`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      },
    });
  } catch (err) {
    if (err instanceof HttpError) {
      throw new Error(`GET pubblico ${path} fallito: ${err.reason()}`);
    }
    throw err;
  }
}

async function apiPost(token, path, body) {
  try {
    return await request(`${SUPABASE_URL}/rest/v1/${path}`, {
      method: "POST",
      headers: {
        ...authHeaders(token),
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    if (err instanceof HttpError) {
      throw new Error(`POST ${path} fallito: ${err.reason()}`);
    }
    throw err;
  }
}

async function apiPatch(token, path, body) {
  try {
    return await request(`${SUPABASE_URL}/rest/v1/${path}`, {
      method: "PATCH",
      headers: {
        ...authHeaders(token),
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    if (err instanceof HttpError) {
      throw new Error(`PATCH ${path} fallito: ${err.reason()}`);
    }
    throw err;
  }
}

async function apiDelete(token, path) {
  try {
    return await request(`${SUPABASE_URL}/rest/v1/${path}`, {
      method: "DELETE",
      headers: {
        ...authHeaders(token),
        Prefer: "return=representation",
      },
    });
  } catch (err) {
    if (err instanceof HttpError) {
      throw new Error(`DELETE ${path} fallito: ${err.reason()}`);
    }
    throw err;
  }
}

async function uploadToStorage(token, bucket, path, fileBuffer, contentType) {
  try {
    await request(`${SUPABASE_URL}/storage/v1/object/${bucket}/${path}`, {
      method: "POST",
      headers: {
        ...authHeaders(token),
        "Content-Type": contentType,
        "Cache-Control": "31536000",
        "x-upsert": "false",
      },
      body: fileBuffer,
    });
  } catch (err) {
    if (err instanceof HttpError) {
      throw new Error(`Upload ${bucket} fallito: ${err.reason()}`);
    }
    throw err;
  }
  return `${SUPABASE_URL}/storage/v1/object/public/${bucket}/${path}`;
}

async function deleteFromStorage(token, bucket, filePaths) {
  const paths = Array.isArray(filePaths) ? filePaths : [filePaths];
  if (paths.length === 0) return;
  try {
    await request(`${SUPABASE_URL}/storage/v1/object/${bucket}`, {
      method: "DELETE",
      headers: {
        ...authHeaders(token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prefixes: paths }),
    });
  } catch (err) {
    console.warn(`Avviso: cancellazione file da storage ${bucket} non riuscita (${err.message})`);
  }
}

async function insertCard(token, { userId, categoryId, name, imageUrl, soundUrl }) {
  const data = await apiPost(token, "user_cards", {
    category_id: categoryId,
    user_id: userId,
    name,
    image_url: imageUrl,
    sound_url: soundUrl,
  });
  return data;
}

async function fetchCategories(token) {
  const categories = await apiGet(
    token,
    "user_categories?select=id,name,emoji,created_at&order=name.asc"
  );

  const counts = {};
  try {
    const cards = await apiGet(token, "user_cards?select=category_id");
    for (const card of cards) {
      counts[card.category_id] = (counts[card.category_id] || 0) + 1;
    }
  } catch (err) {
    console.warn(`Avviso: conteggio card non disponibile (${err.message})`);
  }

  return categories.map((category) => ({
    ...category,
    card_count: counts[category.id] || 0,
  }));
}

async function fetchCards(token) {
  return apiGet(
    token,
    "user_cards?select=id,name,category_id,image_url,sound_url,created_at&order=created_at.asc"
  );
}

async function fetchPublicCategories() {
  const categories = await apiGetPublic(
    "soundpad_public_categories?select=id,slug,name,emoji,sort_order,created_at&order=sort_order.asc,created_at.asc"
  );

  const counts = {};
  try {
    const cards = await apiGetPublic("soundpad_public_cards?select=category_id");
    for (const card of cards) {
      counts[card.category_id] = (counts[card.category_id] || 0) + 1;
    }
  } catch (err) {
    console.warn(`Avviso: conteggio card pubbliche non disponibile (${err.message})`);
  }

  return categories.map((category) => ({
    ...category,
    card_count: counts[category.id] || 0,
    source: "public",
  }));
}

async function fetchPublicCards() {
  const cards = await apiGetPublic(
    "soundpad_public_cards?select=id,name,category_id,image_url,sound_url,created_at&order=created_at.asc"
  );
  return cards.map((card) => ({ ...card, source: "public" }));
}

function listSourceFlags(flags) {
  const showAll = Boolean(flags.all);
  return {
    showAll,
    showPublic: Boolean(flags.public) || showAll,
    showPrivate: !flags.public || showAll,
  };
}

function encodeStoragePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function publicAssetUrl(bucket, path) {
  return `${SUPABASE_URL}/storage/v1/object/public/${bucket}/${encodeStoragePath(path)}`;
}

function isEmojiOnly(value) {
  if (typeof value !== "string" || !value || value.trim() !== value) return false;
  const segments = Array.from(
    new Intl.Segmenter("it", { granularity: "grapheme" }).segment(value)
  );
  return (
    segments.length === 1 &&
    (/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value) ||
      /^[#*0-9]\uFE0F?\u20E3$/u.test(value))
  );
}

function emojiSvg(emoji) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <rect width="1024" height="1024" rx="64" fill="#ffffff"/>
  <text x="512" y="500" text-anchor="middle" dominant-baseline="central"
    font-family="Apple Color Emoji, Segoe UI Emoji, Noto Color Emoji, sans-serif"
    font-size="700">${emoji}</text>
</svg>
`;
}

function planPublicAsset({ rawUrl, bucket, owner, cardId, allowEmoji = false }) {
  if (allowEmoji && isEmojiOnly(rawUrl)) {
    const targetPath = `public/${cardId}/emoji.svg`;
    return {
      bucket,
      sourcePath: null,
      targetPath,
      sourceUrl: null,
      targetUrl: publicAssetUrl(bucket, targetPath),
      emoji: rawUrl,
      generated: {
        body: Buffer.from(emojiSvg(rawUrl)),
        contentType: "image/svg+xml; charset=utf-8",
      },
    };
  }

  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error(
      `Valore ${bucket} vuoto o non testuale per la card ${cardId}.`
    );
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    const preview = rawUrl.length > 240 ? `${rawUrl.slice(0, 240)}…` : rawUrl;
    throw new Error(
      `URL ${bucket} non valido per la card ${cardId}: ${JSON.stringify(preview)}.`
    );
  }

  const projectOrigin = new URL(SUPABASE_URL).origin;
  const prefix = `/storage/v1/object/public/${bucket}/`;
  if (
    url.origin !== projectOrigin ||
    !url.pathname.startsWith(prefix) ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `La card ${cardId} ha un URL non supportato per ${bucket}; ` +
        `atteso ${projectOrigin}${prefix}${owner}/<file>.`
    );
  }

  const sourcePath = decodeURIComponent(url.pathname.slice(prefix.length));
  const ownerPrefix = `${owner}/`;
  if (!sourcePath.startsWith(ownerPrefix) || !SAFE_STORAGE_PATH.test(sourcePath)) {
    throw new Error(
      `La card ${cardId} non usa il percorso semplice ${bucket}/${owner}/<file>.`
    );
  }

  const previousPath = sourcePath.slice(ownerPrefix.length);
  if (!previousPath || previousPath.includes("..") || previousPath.endsWith("/")) {
    throw new Error(
      `Percorso ${bucket} non valido per la card ${cardId}: ${sourcePath}`
    );
  }

  const targetPath = `public/${cardId}/${previousPath}`;
  return {
    bucket,
    sourcePath,
    targetPath,
    sourceUrl: publicAssetUrl(bucket, sourcePath),
    targetUrl: publicAssetUrl(bucket, targetPath),
  };
}

async function objectExists(url, token) {
  const response = await fetch(url, {
    method: "HEAD",
    headers: authHeaders(token),
  });
  if (response.ok) return true;
  if (response.status === 400 || response.status === 404) return false;
  throw new Error(
    `Controllo asset pubblico fallito (${response.status}): ${url}`
  );
}

async function downloadAsset(url, token) {
  const response = await fetch(url, { headers: authHeaders(token) });
  if (!response.ok) {
    throw new Error(`Download asset fallito (${response.status}): ${url}`);
  }
  return {
    body: Buffer.from(await response.arrayBuffer()),
    contentType: response.headers.get("content-type") || "application/octet-stream",
  };
}

async function copyAssetToPublic(asset, token) {
  if (await objectExists(asset.targetUrl, token)) return "presente";
  const source = asset.generated || (await downloadAsset(asset.sourceUrl, token));
  await uploadToStorage(
    token,
    asset.bucket,
    asset.targetPath,
    source.body,
    source.contentType
  );
  return "copiato";
}

async function apiUpsert(token, table, row) {
  try {
    return await request(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=id`, {
      method: "POST",
      headers: {
        ...authHeaders(token),
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=representation",
      },
      body: JSON.stringify(row),
    });
  } catch (err) {
    if (err instanceof HttpError) {
      throw new Error(`UPSERT ${table} fallito: ${err.reason()}`);
    }
    throw err;
  }
}

function cardCount(category) {
  return category.card_count ?? 0;
}

// ── Ricerca e risoluzione categorie ──────────────────────────────────────────
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function foldName(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

function describeCategory(category) {
  return `${category.emoji || DEFAULT_EMOJI} ${category.name} (${category.id})`;
}

function splitFlagList(value) {
  if (value === null || value === undefined) return [];
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function resolveCategory(categories, ref, flagName) {
  const byId = categories.find((category) => category.id === ref);
  if (byId) return byId;

  const bySlug = categories.find(
    (category) => category.slug && category.slug === ref
  );
  if (bySlug) return bySlug;

  if (UUID_RE.test(ref)) {
    throw new Error(
      `${flagName}: nessuna categoria con id ${ref}. ` +
        "Controlla l'UUID con `node upload-card.js categories list`."
    );
  }

  const matches = categories.filter(
    (category) => foldName(category.name) === foldName(ref)
  );
  if (matches.length === 1) return matches[0];

  if (matches.length > 1) {
    throw new Error(
      `${flagName}: più categorie si chiamano "${ref}":\n` +
        matches.map((category) => `  ${describeCategory(category)}`).join("\n") +
        "\nUsa l'UUID per scegliere quella giusta."
    );
  }

  throw new Error(
    `${flagName}: categoria "${ref}" non trovata. Categorie disponibili:\n` +
      categories.map((category) => `  ${describeCategory(category)}`).join("\n")
  );
}

// ── Modalità remota ───────────────────────────────────────────────────────────
async function runRemote({ audioWebm, imagePath, name, category }, connection = null) {
  const ts = Date.now();
  const { token, userId } = connection || (await connect());

  // Audio WebM
  const audioPath = `${userId}/${ts}.webm`;
  console.log(`Upload audio → card-sounds/${audioPath}`);
  const soundUrl = await uploadToStorage(
    token,
    "card-sounds",
    audioPath,
    readFileSync(audioWebm),
    "audio/webm"
  );
  console.log(`Audio URL: ${soundUrl}`);

  // Immagine JPG/PNG
  const imgExt = extname(imagePath).replace(".", "").toLowerCase() || "jpg";
  const contentType = IMAGE_CONTENT_TYPES[imgExt] || "image/jpeg";
  const imgPath = `${userId}/${ts}.${imgExt}`;
  console.log(`Upload immagine → card-images/${imgPath}`);
  const imageUrl = await uploadToStorage(
    token,
    "card-images",
    imgPath,
    readFileSync(imagePath),
    contentType
  );
  console.log(`Immagine URL: ${imageUrl}`);

  // DB
  console.log(`Inserimento card "${name}" nella categoria ${category}...`);
  const card = await insertCard(token, {
    userId,
    categoryId: category,
    name,
    imageUrl,
    soundUrl,
  });
  console.log(`✅ Card creata con successo:`, card);
  console.log(`\nFatto (remoto)!`);
}

// ── Modalità remota pubblica (service_role) ──────────────────────────────────
async function runRemotePublic({ audioWebm, imagePath, name, category }) {
  const token = requireServiceRole();
  const cardId = randomUUID();
  const ts = Date.now();
  const basePath = `public/${cardId}`;
  const audioPath = `${basePath}/${ts}.webm`;

  const imgExt = extname(imagePath).replace(".", "").toLowerCase() || "jpg";
  const contentType = IMAGE_CONTENT_TYPES[imgExt] || "image/jpeg";
  const imgPath = `${basePath}/${ts}.${imgExt}`;

  let audioUploaded = false;
  let imageUploaded = false;
  try {
    console.log(`Upload audio pubblico → card-sounds/${audioPath}`);
    const soundUrl = await uploadToStorage(
      token,
      "card-sounds",
      audioPath,
      readFileSync(audioWebm),
      "audio/webm"
    );
    audioUploaded = true;
    console.log(`Audio URL: ${soundUrl}`);

    console.log(`Upload immagine pubblica → card-images/${imgPath}`);
    const imageUrl = await uploadToStorage(
      token,
      "card-images",
      imgPath,
      readFileSync(imagePath),
      contentType
    );
    imageUploaded = true;
    console.log(`Immagine URL: ${imageUrl}`);

    console.log(
      `Inserimento card pubblica "${name}" nella categoria ${category}...`
    );
    const card = await apiPost(token, "soundpad_public_cards", {
      id: cardId,
      category_id: category,
      name,
      image_url: imageUrl,
      sound_url: soundUrl,
    });
    console.log(`✅ Card pubblica creata con successo:`, card);
    console.log(`\nFatto (pubblico)!`);
  } catch (err) {
    console.warn("Pulizia degli asset pubblici dopo l'errore...");
    if (audioUploaded) await deleteFromStorage(token, "card-sounds", audioPath);
    if (imageUploaded) await deleteFromStorage(token, "card-images", imgPath);
    throw err;
  }
}

// ── Comando: cards add ────────────────────────────────────────────────────────
async function runUpload(flags) {
  const args = parseUploadArgs(flags);
  let { public: publicTarget, prompt, fullPrompt, additionalInfo, audioMode, musicModel, seconds, geminiApiKey, ttsApiKey, ttsVoice, ttsLanguage, ttsPitch, ttsSpeakingRate, elevenLabsApiKey, input, start, end, image, name, category, speechText } = args;

  // La modalità locale è stata rimossa: la CLI lavora solo su Supabase.
  if (flags.mode !== undefined) {
    throw new Error(
      "L'opzione --mode è stata rimossa: cards add lavora solo su Supabase."
    );
  }
  if (flags.key !== undefined) {
    throw new Error(
      "L'opzione --key è stata rimossa insieme alla modalità locale."
    );
  }

  logParams("📋 Parametri upload:", {
    public: publicTarget,
    prompt,
    additionalInfo,
    fullPrompt,
    name,
    category,
    audioMode,
    musicModel,
    seconds: seconds === null ? "nessun taglio" : seconds,
    input,
    start: Number.isFinite(start) ? start : null,
    end: Number.isFinite(end) ? end : null,
    image,
    geminiApiKey: geminiApiKey ? "GEMINI_API_KEY configurata" : "GEMINI_API_KEY assente",
    googleTts: ttsApiKey ? "GOOGLE_TTS_API_KEY configurata" : "GOOGLE_TTS_API_KEY assente",
    ttsVoice: ttsVoice || "casuale (mix maschile/femminile)",
    ttsLanguage,
    ttsPitch: ttsPitch ?? "casuale",
    ttsSpeakingRate: ttsSpeakingRate ?? "casuale",
    elevenLabsApiKey: elevenLabsApiKey ? "configurata" : "assente",
  });

  let tempWebmAudio = null;
  let tempImage = null;

  // Risolve il nome prima di generare audio/immagine: un refuso non deve
  // consumare chiamate AI. La connessione viene riusata da runRemote.
  let remoteConnection = null;
  if (category && (publicTarget || !UUID_RE.test(category))) {
    if (publicTarget) {
      const categories = await fetchPublicCategories();
      const resolved = resolveCategory(categories, category, "--category");
      category = resolved.id;
      args.category = category;
      console.log(`Categoria pubblica "${resolved.name}" → ${resolved.id}`);
    } else {
      remoteConnection = await connect();
      const categories = await fetchCategories(remoteConnection.token);
      const resolved = resolveCategory(categories, category, "--category");
      category = resolved.id;
      args.category = category;
      console.log(`Categoria "${resolved.name}" → ${resolved.id}`);
    }
  }
  // Con un token utente verifichiamo sessione e proprietà della categoria
  // PRIMA delle chiamate AI: un token scaduto o un UUID altrui non devono
  // consumare crediti.
  if (!publicTarget && ACCESS_TOKEN && category) {
    if (!remoteConnection) remoteConnection = await connect();
    const categories = await fetchCategories(remoteConnection.token);
    const owned = categories.find((entry) => entry.id === category);
    if (!owned) {
      throw new Error(
        `Categoria ${category} non trovata tra le categorie dell'utente del token.`
      );
    }
    console.log(`Categoria verificata per l'utente: "${owned.name}" (${owned.id})`);
  }

  if (publicTarget) {
    // Fallisce prima di generare audio/immagine se manca la service_role.
    requireServiceRole();
  }

  try {
    if (prompt || fullPrompt) {
      if (!category) {
        throw new Error("Parametro mancante: --category <uuid_categoria|nome>");
      }

      console.log(`\n🚀 Generazione card per: "${name}"`);
      if (additionalInfo) {
        console.log(`ℹ️  Dettagli aggiuntivi per AI: "${additionalInfo}"`);
      }
      console.log(`🎯 Prompt AI completo: "${fullPrompt}"`);

      // 1. Audio generation
      if (audioMode === "music") {
        if (musicModel !== LYRIA_MODEL) {
          throw new Error(`--music-model supporta solo "${LYRIA_MODEL}".`);
        }
        const musicKey = geminiApiKey;
        if (!musicKey) {
          throw new Error(
            "GEMINI_API_KEY mancante per la generazione musica con Lyria."
          );
        }
        const durationLabel = seconds === null ? "nessun taglio" : `${seconds} secondi`;
        console.log(`Modalità Audio: MUSIC (Google ${LYRIA_MODEL}, ${durationLabel})...`);
        tempWebmAudio = await generateGoogleMusic(fullPrompt, musicKey, seconds);
      } else if (audioMode === "effects") {
        if (!ttsApiKey) {
          throw new Error(
            "GOOGLE_TTS_API_KEY mancante per la voce del nome in modalità effects."
          );
        }
        if (!elevenLabsApiKey) {
          throw new Error(
            "API Key ElevenLabs mancante per la generazione effetti. Passa --elevenlabs-key <key> " +
              "oppure imposta ELEVENLABS_API_KEY o ELEVENLABS_TOKEN."
          );
        }
        const durationLabel = seconds === null ? "durata automatica" : `${seconds} secondi`;
        console.log(
          `Modalità Audio: EFFECTS (nome card via Google TTS + ElevenLabs ${ELEVENLABS_SFX_MODEL}, ${durationLabel})...`
        );
        // Il nome della card è sempre pronunciato da Google TTS; ElevenLabs
        // genera solo l'effetto, accodato dopo la voce.
        const rawAudioFiles = [];
        try {
          const ttsPath = await synthesizeTtsFile(name, {
            label: "TTS del nome",
            apiKey: ttsApiKey,
            voice: ttsVoice,
            languageCode: ttsLanguage,
            pitch: ttsPitch,
            speakingRate: ttsSpeakingRate,
          });
          rawAudioFiles.push(ttsPath);
          const effectPath = await synthesizeElevenLabsSoundEffect(
            fullPrompt,
            elevenLabsApiKey,
            seconds
          );
          rawAudioFiles.push(effectPath);
          tempWebmAudio = concatAudioFilesToWebm(
            [
              { path: ttsPath },
              { path: effectPath, seconds },
            ],
            "nome card + effetto"
          );
        } finally {
          for (const file of rawAudioFiles) {
            try { unlinkSync(file); } catch {}
          }
        }
      } else {
        if (!ttsApiKey) {
          throw new Error(
            "GOOGLE_TTS_API_KEY mancante per la sintesi vocale. " +
              "Impostala nell'ambiente o passa --google-tts-key <key>."
          );
        }
        console.log("Modalità Audio: VOICE (Google Text-to-Speech)...");
        tempWebmAudio = await generateTtsAudio(speechText, {
          label: "TTS della voce",
          apiKey: ttsApiKey,
          voice: ttsVoice,
          languageCode: ttsLanguage,
          pitch: ttsPitch,
          speakingRate: ttsSpeakingRate,
        });
      }

      // 2. Image generation
      if (!geminiApiKey) {
        throw new Error(
          "GEMINI_API_KEY mancante per la generazione immagini."
        );
      }
      console.log(`Generazione Immagine con Nano Banana (${NANO_BANANA_MODEL})...`);
      tempImage = await generateGoogleImage(fullPrompt, geminiApiKey);

      args.audioWebm = tempWebmAudio;
      args.imagePath = tempImage;
    } else {
      // Flusso legacy da video / file audio
      if (!input || isNaN(start) || isNaN(end) || !name || !category) {
        console.error(
          "Parametri mancanti per cards add. Usa:\n\n" +
            "  # DA PROMPT (AI):\n" +
            "  GEMINI_API_KEY=*** GOOGLE_TTS_API_KEY=*** node upload-card.js cards add \\\n" +
            '    --prompt "Un leone ruggente nella savana" \\\n' +
            "    --category <uuid_categoria|nome> [--audio-mode voice|music|effects] [--name \"Leone\"]\n\n" +
            "  # DA VIDEO/FILE:\n" +
            "  node upload-card.js cards add \\\n" +
            "    --input video.mp4 --start 0 --end 15 \\\n" +
            '    [--image frame.jpg] --name "Leone" --category <categoria_id>'
        );
        process.exit(1);
      }

      if (end <= start) {
        throw new Error(`--end (${end}) deve essere > --start (${start})`);
      }

      if (!image) {
        if (!isVideoFile(input)) {
          throw new Error(
            "--image mancante: con un input audio serve un'immagine (--image <file>)."
          );
        }
        tempImage = extractMidFrame(input, start, end);
        args.imagePath = tempImage;
      } else {
        args.imagePath = image;
      }

      tempWebmAudio = trimToWebm(input, start, end);
      args.audioWebm = tempWebmAudio;
    }

    if (publicTarget) {
      await runRemotePublic(args);
    } else {
      await runRemote(args, remoteConnection);
    }
  } finally {
    if (tempWebmAudio) {
      try { unlinkSync(tempWebmAudio); } catch {}
    }
    if (tempImage && prompt) {
      try { unlinkSync(tempImage); } catch {}
    }
  }
}

// ── Comandi Categorie e Card ──────────────────────────────────────────────────
async function runCategories(flags) {
  const source = listSourceFlags(flags);
  const categories = [];

  if (source.showPrivate) {
    const { token } = await connect();
    console.error("Carico categorie personali...");
    categories.push(
      ...(await fetchCategories(token)).map((category) => ({
        ...category,
        source: "private",
      }))
    );
  }
  if (source.showPublic) {
    console.error("Carico categorie pubbliche...");
    categories.push(...(await fetchPublicCategories()));
  }

  if (flags.json) {
    console.log(JSON.stringify(categories, null, 2));
    return;
  }

  if (categories.length === 0) {
    console.log("\nNessuna categoria trovata.");
    return;
  }

  const showType = source.showPrivate && source.showPublic;
  const showSlug = source.showPublic;
  const typeWidth = 9; // "personale" / "pubblica"
  const nameWidth = Math.max(4, ...categories.map((c) => (c.name || "").length));
  const slugWidth = Math.max(
    4,
    ...categories.map((c) => (c.slug || "-").length)
  );

  const headerParts = [];
  if (showType) headerParts.push("TIPO".padEnd(typeWidth));
  headerParts.push("ID".padEnd(36), "ICONA".padEnd(8), "NOME".padEnd(nameWidth));
  if (showSlug) headerParts.push("SLUG".padEnd(slugWidth));
  headerParts.push("CARD".padStart(5));
  const header = headerParts.join("  ");

  console.log(`\n${header}`);
  console.log("-".repeat(header.length));
  for (const category of categories) {
    const rowParts = [];
    if (showType) {
      rowParts.push(
        (category.source === "public" ? "pubblica" : "personale").padEnd(typeWidth)
      );
    }
    rowParts.push(
      category.id.padEnd(36),
      (category.emoji || DEFAULT_EMOJI).padEnd(8),
      (category.name || "").padEnd(nameWidth)
    );
    if (showSlug) rowParts.push((category.slug || "-").padEnd(slugWidth));
    rowParts.push(String(cardCount(category)).padStart(5));
    console.log(rowParts.join("  "));
  }
  console.log(`\nTotale: ${categories.length} categorie`);
}

async function runCards(flags) {
  // cards list mostra sempre tutte le card: CAT resta il default solo per
  // i comandi che modificano/creano contenuti (add, move, delete, video).
  const categoryRef = flagValue(flags, "category");
  const source = listSourceFlags(flags);
  const categories = [];
  const cards = [];

  if (source.showPrivate) {
    const { token } = await connect();
    console.error("Carico categorie e card personali...");
    categories.push(
      ...(await fetchCategories(token)).map((category) => ({
        ...category,
        source: "private",
      }))
    );
    cards.push(
      ...(await fetchCards(token)).map((card) => ({ ...card, source: "private" }))
    );
  }
  if (source.showPublic) {
    console.error("Carico contenuti pubblici...");
    categories.push(...(await fetchPublicCategories()));
    cards.push(...(await fetchPublicCards()));
  }

  const filter = categoryRef
    ? resolveCategory(categories, categoryRef, "--category")
    : null;
  const selected = filter
    ? cards.filter((card) => card.category_id === filter.id)
    : cards;

  const categoryById = new Map(
    categories.map((category) => [category.id, category])
  );
  const rows = selected.map((card) => {
    const category = categoryById.get(card.category_id);
    return {
      ...card,
      category_name: category ? category.name : null,
      category_emoji: category ? category.emoji || DEFAULT_EMOJI : null,
      source: card.source || category?.source || "private",
    };
  });

  if (flags.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  if (rows.length === 0) {
    console.log(
      filter
        ? `Nessuna card trovata in ${describeCategory(filter)}.`
        : "Nessuna card trovata."
    );
    return;
  }

  const showType = source.showPrivate && source.showPublic;
  const typeWidth = 9;
  const nameWidth = Math.max(4, ...rows.map((row) => (row.name || "").length));
  const categoryWidth = Math.max(
    4,
    ...rows.map((row) => (row.category_name || "").length)
  );

  const headerParts = [];
  if (showType) headerParts.push("TIPO".padEnd(typeWidth));
  headerParts.push(
    "ID".padEnd(36),
    "NOME".padEnd(nameWidth),
    "CATEGORIA".padEnd(categoryWidth + 3),
    "AUDIO",
    "IMMAGINE"
  );
  const header = headerParts.join("  ");

  console.log(`\n${header}`);
  console.log("-".repeat(header.length + 30));
  for (const row of rows) {
    const rowParts = [];
    if (showType) {
      rowParts.push(
        (row.source === "public" ? "pubblica" : "personale").padEnd(typeWidth)
      );
    }
    rowParts.push(
      row.id.padEnd(36),
      (row.name || "").padEnd(nameWidth),
      `${row.category_emoji || DEFAULT_EMOJI} ${row.category_name || "?"}`.padEnd(
        categoryWidth + 3
      ),
      row.sound_url ? "✓ Audio" : "✗ Audio",
      row.image_url ? "✓ Immagine" : "✗ Immagine"
    );
    console.log(rowParts.join("  "));
  }
  console.log(`\nTotale: ${rows.length} card`);
}

// ── Comando: cards move (sposta card tra categorie) ───────────────────────────
// Seleziona le card da spostare con gli stessi criteri di cards move.
function selectCardsForMove({ cards, categories, ids, names, source }) {
  const categoryById = new Map(categories.map((category) => [category.id, category]));
  const cardById = new Map(cards.map((card) => [card.id, card]));
  let candidates = [];
  const unscopedMatches = new Map();

  if (ids.length > 0) {
    const missing = [];
    for (const id of ids) {
      const card = cardById.get(id);
      if (card) candidates.push(card);
      else missing.push(id);
    }
    if (missing.length > 0) {
      throw new Error(`Card non trovate con ID:\n  ${missing.join("\n  ")}`);
    }
  } else if (names.length > 0) {
    for (const name of names) {
      const matches = cards.filter((card) => foldName(card.name) === foldName(name));
      const scoped = source
        ? matches.filter((card) => card.category_id === source.id)
        : matches;

      if (matches.length === 0) {
        throw new Error(`Nessuna card trovata con nome "${name}".`);
      }
      if (scoped.length === 0) {
        throw new Error(
          `La card "${name}" non è in ${describeCategory(source)}. Si trova in:\n` +
            matches
              .map((card) => {
                const category = categoryById.get(card.category_id);
                return `  ${card.id}  "${card.name}" in ${
                  category ? describeCategory(category) : card.category_id
                }`;
              })
              .join("\n")
        );
      }
      if (scoped.length > 1) {
        throw new Error(
          `Più card si chiamano "${name}" nella stessa categoria:\n` +
            scoped.map((card) => `  ${card.id}  "${card.name}"`).join("\n") +
            "\nUsa --id <uuid> per scegliere quella giusta."
        );
      }
      if (!source && matches.length > 1) {
        unscopedMatches.set(name, matches);
      }
      candidates.push(scoped[0]);
    }

    if (unscopedMatches.size > 0) {
      const lines = [];
      for (const [name, matches] of unscopedMatches) {
        lines.push(`"${name}":`);
        for (const card of matches) {
          const category = categoryById.get(card.category_id);
          lines.push(
            `  ${card.id}  in ${category ? describeCategory(category) : card.category_id}`
          );
        }
      }
      throw new Error(
        "Alcune card con lo stesso nome esistono in più categorie. " +
          "Aggiungi --from <categoria> per disambiguare:\n" +
          lines.join("\n")
      );
    }
  } else {
    if (!source) {
      throw new Error("--all richiede --from <categoria>.");
    }
    candidates = cards.filter((card) => card.category_id === source.id);
  }

  return candidates;
}

// Sposta card personali in una categoria pubblica: copia gli asset sotto
// public/<card_uuid>/, inserisce/aggiorna soundpad_public_cards e rimuove le
// righe personali. I vecchi asset <user_id>/ restano nel bucket.
async function runMoveCardToPublic(flags) {
  const toRef = flagValue(flags, "to") || flagValue(flags, "destination");
  const fromRef = flagValue(flags, "from") || flagValue(flags, "source");
  const moveAll = Boolean(flags.all);
  const dryRun = Boolean(flags["dry-run"]);
  const jsonOutput = Boolean(flags.json);
  const info = jsonOutput ? console.error : console.log;

  const ids = [
    ...splitFlagList(flagValue(flags, "id")),
    ...splitFlagList(flagValue(flags, "ids")),
  ];
  const names = [
    ...splitFlagList(flagValue(flags, "name")),
    ...splitFlagList(flagValue(flags, "names")),
  ];

  if (!toRef) {
    throw new Error("Parametro mancante: --to <uuid|slug|nome categoria pubblica>");
  }
  if (moveAll && (ids.length > 0 || names.length > 0)) {
    throw new Error(
      "Usa --all da solo, oppure --id/--ids/--name/--names per scegliere le card."
    );
  }
  if (!moveAll && ids.length === 0 && names.length === 0) {
    throw new Error(
      "Indica le card da spostare: --id <uuid>, --ids <uuid1,uuid2>, " +
        '--name "Leone", --names "Leone,Gatto", oppure --all --from <categoria>.'
    );
  }
  if (moveAll && !fromRef) {
    throw new Error(
      "--all richiede --from <categoria>: sposterebbe tutte le card dell'utente."
    );
  }

  const { token, userId } = await connect();
  console.error("Carico categorie personali e card...");
  const privateCategories = await fetchCategories(token);
  const source = fromRef
    ? resolveCategory(privateCategories, fromRef, "--from")
    : null;
  const cards = await fetchCards(token);
  let candidates = selectCardsForMove({
    cards,
    categories: privateCategories,
    ids,
    names,
    source,
  });

  if (source) {
    const outside = candidates.filter((card) => card.category_id !== source.id);
    if (outside.length > 0) {
      throw new Error(
        `Queste card non sono in ${describeCategory(source)}:\n` +
          outside.map((card) => `  ${card.id}  "${card.name}"`).join("\n")
      );
    }
  }

  candidates = [...new Map(candidates.map((card) => [card.id, card])).values()];
  if (candidates.length === 0) {
    info("\nNessuna card da spostare.");
    if (jsonOutput) {
      console.log(JSON.stringify({ destination: toRef, moved: [], failed: [] }, null, 2));
    }
    return;
  }

  console.error("Carico categorie pubbliche...");
  const publicCategories = await fetchPublicCategories();
  const destination = resolveCategory(publicCategories, toRef, "--to");

  const categoryById = new Map(
    privateCategories.map((category) => [category.id, category])
  );
  const plans = candidates.map((card) => ({
    card,
    image: planPublicAsset({
      rawUrl: card.image_url,
      bucket: "card-images",
      owner: userId,
      cardId: card.id,
      allowEmoji: true,
    }),
    sound: planPublicAsset({
      rawUrl: card.sound_url,
      bucket: "card-sounds",
      owner: userId,
      cardId: card.id,
    }),
  }));

  info(
    `\nSposto ${plans.length} card verso la categoria pubblica ${describeCategory(destination)}:`
  );
  for (const plan of plans) {
    const category = categoryById.get(plan.card.category_id);
    info(
      `  - "${plan.card.name}" (${plan.card.id})  ${
        category ? `da ${describeCategory(category)}` : "categoria sconosciuta"
      }`
    );
    for (const asset of [plan.image, plan.sound]) {
      const sourceLabel = asset.emoji
        ? `emoji ${asset.emoji} (SVG)`
        : asset.sourcePath;
      info(`      ${asset.bucket}: ${sourceLabel} -> ${asset.targetPath}`);
    }
  }

  if (dryRun) {
    if (jsonOutput) {
      console.log(
        JSON.stringify(
          {
            dryRun: true,
            destination,
            cards: plans.map(({ card, image, sound }) => ({
              id: card.id,
              name: card.name,
              from_category_id: card.category_id,
              image: { targetPath: image.targetPath, targetUrl: image.targetUrl },
              sound: { targetPath: sound.targetPath, targetUrl: sound.targetUrl },
            })),
          },
          null,
          2
        )
      );
    } else {
      console.log("\n[Dry run] Nessuna modifica eseguita su DB e Storage.");
    }
    return;
  }

  const serviceToken = requireServiceRole();
  const moved = [];
  const failed = [];

  for (const plan of plans) {
    try {
      const imageResult = await copyAssetToPublic(plan.image, serviceToken);
      const soundResult = await copyAssetToPublic(plan.sound, serviceToken);
      await apiUpsert(serviceToken, "soundpad_public_cards", {
        id: plan.card.id,
        category_id: destination.id,
        name: plan.card.name,
        image_url: plan.image.targetUrl,
        sound_url: plan.sound.targetUrl,
        created_at: plan.card.created_at,
      });
      await apiDelete(
        serviceToken,
        `user_cards?id=eq.${encodeURIComponent(plan.card.id)}`
      );
      moved.push(plan.card);
      info(
        `  ✅ "${plan.card.name}" pubblicata (asset: ${imageResult}, ${soundResult}).`
      );
    } catch (err) {
      failed.push({ card: plan.card, message: err.message });
      console.warn(`  ⚠️  Salto "${plan.card.name}": ${err.message}`);
    }
  }

  if (failed.length > 0) {
    console.warn(`\n⚠️  Card non spostate (${failed.length}):`);
    for (const failure of failed) {
      console.warn(`  - "${failure.card.name}": ${failure.message}`);
    }
  }
  info(
    `\nRiepilogo: ${moved.length} card spostate in pubblico, ${failed.length} fallite.`
  );

  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          destination,
          moved: moved.map((card) => ({ id: card.id, name: card.name })),
          failed: failed.map((failure) => ({
            id: failure.card.id,
            name: failure.card.name,
            error: failure.message,
          })),
        },
        null,
        2
      )
    );
  }

  if (moved.length === 0) {
    throw new Error("Nessuna card è stata spostata in pubblico.");
  }
}

async function runMoveCard(flags) {
  if (flags.public) {
    return runMoveCardToPublic(flags);
  }

  const toRef = flagValue(flags, "to") || flagValue(flags, "destination");
  const fromRef = flagValue(flags, "from") || flagValue(flags, "source");
  const moveAll = Boolean(flags.all);
  const dryRun = Boolean(flags["dry-run"]);
  const jsonOutput = Boolean(flags.json);
  const info = jsonOutput ? console.error : console.log;

  const ids = [
    ...splitFlagList(flagValue(flags, "id")),
    ...splitFlagList(flagValue(flags, "ids")),
  ];
  const names = [
    ...splitFlagList(flagValue(flags, "name")),
    ...splitFlagList(flagValue(flags, "names")),
  ];

  if (!toRef) {
    throw new Error('Parametro mancante: --to <uuid|nome categoria di destinazione>');
  }
  if (moveAll && (ids.length > 0 || names.length > 0)) {
    throw new Error("Usa --all da solo, oppure --id/--ids/--name/--names per scegliere le card.");
  }
  if (!moveAll && ids.length === 0 && names.length === 0) {
    throw new Error(
      "Indica le card da spostare: --id <uuid>, --ids <uuid1,uuid2>, " +
        '--name "Leone", --names "Leone,Gatto", oppure --all --from <categoria>.'
    );
  }
  if (moveAll && !fromRef) {
    throw new Error(
      "--all richiede --from <categoria>: sposterebbe tutte le card dell'utente."
    );
  }

  const { token } = await connect();
  console.error("Carico categorie e card...");
  const categories = await fetchCategories(token);
  const categoryById = new Map(categories.map((category) => [category.id, category]));

  const destination = resolveCategory(categories, toRef, "--to");
  const source = fromRef ? resolveCategory(categories, fromRef, "--from") : null;

  if (source && source.id === destination.id) {
    throw new Error(
      `La categoria di partenza e quella di destinazione coincidono: ${describeCategory(destination)}`
    );
  }

  const cards = await fetchCards(token);
  const cardById = new Map(cards.map((card) => [card.id, card]));
  let candidates = [];
  let unscopedMatches = new Map();

  if (ids.length > 0) {
    const missing = [];
    for (const id of ids) {
      const card = cardById.get(id);
      if (card) candidates.push(card);
      else missing.push(id);
    }
    if (missing.length > 0) {
      throw new Error(`Card non trovate con ID:\n  ${missing.join("\n  ")}`);
    }
  } else if (names.length > 0) {
    for (const name of names) {
      const matches = cards.filter((card) => foldName(card.name) === foldName(name));
      const scoped = source
        ? matches.filter((card) => card.category_id === source.id)
        : matches;

      if (matches.length === 0) {
        throw new Error(`Nessuna card trovata con nome "${name}".`);
      }
      if (scoped.length === 0) {
        throw new Error(
          `La card "${name}" non è in ${describeCategory(source)}. Si trova in:\n` +
            matches
              .map((card) => {
                const category = categoryById.get(card.category_id);
                return `  ${card.id}  "${card.name}" in ${
                  category ? describeCategory(category) : card.category_id
                }`;
              })
              .join("\n")
        );
      }
      if (scoped.length > 1) {
        throw new Error(
          `Più card si chiamano "${name}" nella stessa categoria:\n` +
            scoped.map((card) => `  ${card.id}  "${card.name}"`).join("\n") +
            "\nUsa --id <uuid> per scegliere quella giusta."
        );
      }
      if (!source && matches.length > 1) {
        unscopedMatches.set(name, matches);
      }
      candidates.push(scoped[0]);
    }

    if (unscopedMatches.size > 0) {
      const lines = [];
      for (const [name, matches] of unscopedMatches) {
        lines.push(`"${name}":`);
        for (const card of matches) {
          const category = categoryById.get(card.category_id);
          lines.push(
            `  ${card.id}  in ${category ? describeCategory(category) : card.category_id}`
          );
        }
      }
      throw new Error(
        "Alcune card con lo stesso nome esistono in più categorie. " +
          "Aggiungi --from <categoria> per disambiguare:\n" +
          lines.join("\n")
      );
    }
  } else {
    candidates = cards.filter((card) => card.category_id === source.id);
  }

  if (source) {
    const outside = candidates.filter((card) => card.category_id !== source.id);
    if (outside.length > 0) {
      throw new Error(
        `Queste card non sono in ${describeCategory(source)}:\n` +
          outside
            .map((card) => {
              const category = categoryById.get(card.category_id);
              return `  ${card.id}  "${card.name}" in ${
                category ? describeCategory(category) : card.category_id
              }`;
            })
            .join("\n")
      );
    }
  }

  // Deduplica (es. stesso id indicato con --id e --ids)
  candidates = [...new Map(candidates.map((card) => [card.id, card])).values()];

  const alreadyThere = candidates.filter(
    (card) => card.category_id === destination.id
  );
  candidates = candidates.filter((card) => card.category_id !== destination.id);

  if (alreadyThere.length > 0) {
    info(
      `ℹ️  ${alreadyThere.length} card già in ${describeCategory(destination)}, saltate:`
    );
    for (const card of alreadyThere) {
      info(`  - "${card.name}" (${card.id})`);
    }
  }

  if (candidates.length === 0) {
    info("\nNessuna card da spostare.");
    if (jsonOutput) {
      console.log(
        JSON.stringify(
          {
            source,
            destination,
            moved: [],
            failed: [],
            alreadyThere: alreadyThere.map((card) => ({ id: card.id, name: card.name })),
          },
          null,
          2
        )
      );
    }
    return;
  }

  info(
    `\nSposto ${candidates.length} card verso ${describeCategory(destination)}:`
  );
  for (const card of candidates) {
    const category = categoryById.get(card.category_id);
    info(
      `  - "${card.name}" (${card.id})  ${
        category ? `da ${describeCategory(category)}` : "categoria sconosciuta"
      }`
    );
  }

  if (dryRun) {
    if (jsonOutput) {
      console.log(
        JSON.stringify(
          {
            dryRun: true,
            source,
            destination,
            cards: candidates.map((card) => ({
              id: card.id,
              name: card.name,
              from_category_id: card.category_id,
            })),
            alreadyThere: alreadyThere.map((card) => ({ id: card.id, name: card.name })),
          },
          null,
          2
        )
      );
    } else {
      console.log("\n[Dry run] Nessuna modifica eseguita su Supabase.");
    }
    return;
  }

  const moved = [];
  const failed = [];

  for (const card of candidates) {
    const category = categoryById.get(card.category_id);
    info(
      `\n🔀 Sposto "${card.name}" da ${
        category ? describeCategory(category) : card.category_id
      } → ${describeCategory(destination)}...`
    );
    try {
      const updated = await apiPatch(
        token,
        `user_cards?id=eq.${encodeURIComponent(card.id)}`,
        { category_id: destination.id }
      );
      if (!Array.isArray(updated) || updated.length === 0) {
        throw new Error("nessuna riga aggiornata (permessi o card inesistente)");
      }
      moved.push(card);
      info(`  ✅ Spostata.`);
    } catch (err) {
      failed.push({ card, message: err.message });
      console.warn(`  ⚠️  Salto "${card.name}": ${err.message}`);
    }
  }

  if (failed.length > 0) {
    console.warn(`\n⚠️  Card non spostate (${failed.length}):`);
    for (const failure of failed) {
      console.warn(`  - "${failure.card.name}": ${failure.message}`);
    }
  }
  info(`\nRiepilogo: ${moved.length} card spostate, ${failed.length} fallite.`);

  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          source,
          destination,
          moved: moved.map((card) => ({ id: card.id, name: card.name })),
          failed: failed.map((failure) => ({
            id: failure.card.id,
            name: failure.card.name,
            error: failure.message,
          })),
          alreadyThere: alreadyThere.map((card) => ({ id: card.id, name: card.name })),
        },
        null,
        2
      )
    );
  }

  if (moved.length === 0) {
    throw new Error("Nessuna card è stata spostata.");
  }
}

async function runDeleteCard(flags) {
  const cardId = flagValue(flags, "id");
  const cardName = flagValue(flags, "name");
  const publicTarget = Boolean(flags.public);
  const categoryRef = selectedCategoryRef(flags);
  const deleteAll = Boolean(flags.all);
  const dryRun = Boolean(flags["dry-run"]);

  if (!cardId && !cardName) {
    throw new Error(
      'Indica la card da eliminare: --id <uuid> oppure --name "Nome card".'
    );
  }

  let token;
  let categories;
  let cards;
  let table;
  if (publicTarget) {
    token = dryRun ? SUPABASE_ANON_KEY : requireServiceRole();
    console.error("Carico categorie e card pubbliche...");
    categories = await fetchPublicCategories();
    cards = await fetchPublicCards();
    table = "soundpad_public_cards";
  } else {
    ({ token } = await connect());
    console.error("Carico categorie e card...");
    categories = await fetchCategories(token);
    cards = await fetchCards(token);
    table = "user_cards";
  }

  const filterCategory = categoryRef
    ? resolveCategory(categories, categoryRef, "--category")
    : null;
  let candidates = [];

  if (cardId) {
    candidates = cards.filter((c) => c.id === cardId);
    if (candidates.length === 0) {
      throw new Error(`Nessuna card trovata con ID ${cardId}`);
    }
  } else {
    candidates = cards.filter(
      (c) => foldName(c.name) === foldName(cardName)
    );
    if (filterCategory) {
      candidates = candidates.filter((c) => c.category_id === filterCategory.id);
    }
  }

  if (candidates.length === 0) {
    throw new Error(
      `Nessuna card trovata` +
        (cardName ? ` con nome "${cardName}"` : "") +
        (filterCategory ? ` in ${describeCategory(filterCategory)}` : "") +
        "."
    );
  }

  if (candidates.length > 1 && !deleteAll) {
    throw new Error(
      `Trovate ${candidates.length} card con il nome "${cardName}":\n` +
        candidates.map((c) => `  ${c.id}  "${c.name}"`).join("\n") +
        "\nUsa --id <uuid> per sceglierne una, oppure passa --all per eliminarle tutte."
    );
  }

  console.log(`\nCard identificate per l'eliminazione (${candidates.length}):`);
  for (const c of candidates) {
    console.log(`  - [${c.id}] "${c.name}"`);
    if (c.image_url) console.log(`    Immagine: ${c.image_url}`);
    if (c.sound_url) console.log(`    Audio:    ${c.sound_url}`);
  }

  if (dryRun) {
    console.log(`\n[Dry run] Nessuna modifica eseguita su DB e Storage.`);
    return;
  }

  for (const card of candidates) {
    console.log(`\nEliminazione card "${card.name}" (${card.id})...`);

    // 1. Storage cleanup - Image
    if (card.image_url && card.image_url.includes("/card-images/")) {
      const imgPath = card.image_url.split("/card-images/")[1];
      if (imgPath) {
        console.log(`  🗑️  Cancellazione immagine da storage: card-images/${imgPath}`);
        await deleteFromStorage(token, "card-images", imgPath);
      }
    }

    // 2. Storage cleanup - Sound
    if (card.sound_url && card.sound_url.includes("/card-sounds/")) {
      const sndPath = card.sound_url.split("/card-sounds/")[1];
      if (sndPath) {
        console.log(`  🗑️  Cancellazione audio da storage: card-sounds/${sndPath}`);
        await deleteFromStorage(token, "card-sounds", sndPath);
      }
    }

    // 3. Database record deletion
    console.log(`  🗑️  Cancellazione record dal database ${table}...`);
    await apiDelete(token, `${table}?id=eq.${encodeURIComponent(card.id)}`);
    console.log(`  ✅ Card "${card.name}" eliminata con successo da DB e Storage!`);
  }

  console.log(`\nOperazione completata: ${candidates.length} card eliminate.`);
}

async function runCreatePublicCategory(flags, name, emoji) {
  const token = requireServiceRole();
  const rawSlug = flagValue(flags, "slug");
  const slug = rawSlug === null ? null : normalizePublicSlug(rawSlug);
  const sortOrder = parseSortOrder(flagValue(flags, "sort-order"));

  console.error(`Creazione categoria pubblica "${name}" ${emoji}...`);
  const [category] = await apiPost(token, "soundpad_public_categories", {
    name,
    emoji,
    slug,
    sort_order: sortOrder,
  });

  process.env.PUBLIC_CAT = category.id;
  writeFileSync(PUBLIC_CATEGORY_STATE_FILE, `PUBLIC_CAT=${category.id}\n`);
  console.error(
    `PUBLIC_CAT=${category.id} salvata in ${PUBLIC_CATEGORY_STATE_FILE}`
  );

  if (flags.export) {
    console.log(`export PUBLIC_CAT=${category.id}`);
    return;
  }

  if (flags.json) {
    console.log(JSON.stringify(category, null, 2));
    return;
  }

  console.log(`\nCategoria pubblica creata!`);
  console.log(`  ID:    ${category.id}`);
  console.log(`  Nome:  ${category.emoji} ${category.name}`);
  console.log(`  Slug:  ${category.slug || "-"}`);
  console.log(
    `\nPUBLIC_CAT=${category.id} impostata per i comandi con --public.`
  );
  console.log(`Per esportarla anche in questa shell: export PUBLIC_CAT=${category.id}`);
}

async function runCreateCategory(flags) {
  const publicTarget = Boolean(flags.public);
  const name = flagValue(flags, "name");
  const emoji = flagValue(flags, "emoji") || DEFAULT_EMOJI;

  if (!name || !name.trim()) {
    throw new Error('Parametro mancante: --name "Nome categoria"');
  }

  if (publicTarget) {
    return runCreatePublicCategory(flags, name.trim(), emoji);
  }

  const { token, userId } = await connect();
  console.error(`Creazione categoria "${name.trim()}" ${emoji}...`);

  const [category] = await apiPost(token, "user_categories", {
    user_id: userId,
    name: name.trim(),
    emoji,
  });

  // Salva la categoria corrente così i comandi successivi la usano di default.
  process.env.CAT = category.id;
  writeFileSync(CATEGORY_STATE_FILE, `CAT=${category.id}\n`);
  console.error(`CAT=${category.id} salvata in ${CATEGORY_STATE_FILE}`);

  if (flags.export) {
    console.log(`export CAT=${category.id}`);
    return;
  }

  if (flags.json) {
    console.log(JSON.stringify(category, null, 2));
    return;
  }

  console.log(`\nCategoria creata!`);
  console.log(`  ID:    ${category.id}`);
  console.log(`  Nome:  ${category.emoji} ${category.name}`);
  console.log(`\nCAT=${category.id} impostata automaticamente per i prossimi comandi.`);
  console.log(`Per esportarla anche in questa shell: export CAT=${category.id}`);
}

// ── Comando: categories delete (solo contenuti pubblici) ─────────────────────
async function runDeleteCategory(flags) {
  if (!flags.public) {
    throw new Error(
      "categories delete è disponibile solo con --public; la cancellazione " +
        "delle categorie personali non è supportata."
    );
  }

  const targetRef =
    flagValue(flags, "id") ||
    flagValue(flags, "slug") ||
    flagValue(flags, "name") ||
    process.env.PUBLIC_CAT;
  if (!targetRef) {
    throw new Error(
      "Indica la categoria pubblica: --id <uuid>, --name \"Nome\" oppure --slug <slug>."
    );
  }

  const dryRun = Boolean(flags["dry-run"]);
  const force = Boolean(flags.force);
  const categories = await fetchPublicCategories();
  const category = resolveCategory(categories, targetRef, "--id/--name/--slug");
  const cards = (await fetchPublicCards()).filter(
    (card) => card.category_id === category.id
  );

  console.log(`\nCategoria pubblica: ${describeCategory(category)}`);
  console.log(`Slug: ${category.slug || "-"}`);
  console.log(`Card contenute: ${cards.length}`);

  if (dryRun) {
    for (const card of cards) {
      console.log(`  - [${card.id}] "${card.name}"`);
      if (card.image_url) console.log(`    Immagine: ${card.image_url}`);
      if (card.sound_url) console.log(`    Audio:    ${card.sound_url}`);
    }
    if (cards.length > 0 && !force) {
      console.log(
        `\n⚠️  Senza --force la categoria non verrebbe eliminata: contiene ${cards.length} card.`
      );
    }
    console.log("\n[Dry run] Nessuna modifica eseguita su DB e Storage.");
    return;
  }

  if (cards.length > 0 && !force) {
    throw new Error(
      `La categoria contiene ${cards.length} card. ` +
        "Passa --force per eliminarle insieme alla categoria."
    );
  }

  const token = requireServiceRole();

  for (const card of cards) {
    if (card.image_url && card.image_url.includes("/card-images/")) {
      const imgPath = card.image_url.split("/card-images/")[1];
      if (imgPath) {
        console.log(`  🗑️  Cancellazione immagine: card-images/${imgPath}`);
        await deleteFromStorage(token, "card-images", imgPath);
      }
    }
    if (card.sound_url && card.sound_url.includes("/card-sounds/")) {
      const sndPath = card.sound_url.split("/card-sounds/")[1];
      if (sndPath) {
        console.log(`  🗑️  Cancellazione audio: card-sounds/${sndPath}`);
        await deleteFromStorage(token, "card-sounds", sndPath);
      }
    }
  }

  console.log(`\n🗑️  Eliminazione categoria pubblica ${describeCategory(category)}...`);
  await apiDelete(
    token,
    `soundpad_public_categories?id=eq.${encodeURIComponent(category.id)}`
  );

  if (process.env.PUBLIC_CAT === category.id) {
    try { unlinkSync(PUBLIC_CATEGORY_STATE_FILE); } catch {}
    delete process.env.PUBLIC_CAT;
  }

  console.log(
    `\nOperazione completata: categoria e ${cards.length} card eliminate.`
  );
}

// ── Comando: cards video (categoria Supabase → video locale) ──────────────────
function safeFileName(value, fallback = "video") {
  const cleaned = String(value || "")
    .normalize("NFC")
    .trim()
    .replace(/[/\\:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || fallback;
}

// Timestamp leggibile e sicuro per i nomi file: 2026-11-27_15-42-10.
// Serve a non sovrascrivere i video quando il comando gira in batch.
function fileTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`
  );
}

function extensionFromUrl(url) {
  try {
    return extname(new URL(url).pathname).replace(".", "").toLowerCase() || "bin";
  } catch {
    return "bin";
  }
}

async function downloadToFile(url, dir, prefix) {
  console.error(`🌐 GET ${redactUrl(url)}`);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Download fallito (${response.status}) da ${redactUrl(url)}`
    );
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const file = join(
    dir,
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${extensionFromUrl(url)}`
  );
  writeFileSync(file, buffer);
  console.error(`   ← ${buffer.length} bytes → ${file}`);
  return file;
}

function runFfmpeg(args, label) {
  const display = ["ffmpeg", ...args]
    .map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg))
    .join(" ");
  if (label) console.log(label);
  console.error(`   Comando: ${display}`);

  const result = spawnSync("ffmpeg", args, { encoding: "utf8" });
  if (result.error) {
    throw new Error(`Impossibile eseguire ffmpeg: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const details = (result.stderr || "").trim().split("\n").slice(-3).join(" ");
    throw new Error(`ffmpeg fallito (exit ${result.status}): ${details}`);
  }
}

function videoScaleFilter(size) {
  const [width, height] = size.split("x");
  return (
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=white,setsar=1,format=yuv420p`
  );
}

// Costruisce un segmento video: immagine fissa + [TTS del nome][audio Supabase],
// oppure [audio Supabase][TTS del nome] con --audio-order sound-first.
async function buildCardSegment({
  card,
  index,
  size,
  fps,
  soundFirst,
  gap,
  workDir,
  ttsApiKey,
  ttsVoice,
  ttsLanguage,
  ttsPitch,
  ttsSpeakingRate,
}) {
  if (!card.image_url) throw new Error("immagine mancante su Supabase");
  if (!card.sound_url) throw new Error("audio mancante su Supabase");

  console.log(`🖼️  Scarico l'immagine della card...`);
  const imagePath = await downloadToFile(card.image_url, workDir, `img-${index}`);

  console.log(`🔊 Scarico l'audio della card...`);
  const soundPath = await downloadToFile(card.sound_url, workDir, `snd-${index}`);

  console.log(`🗣️  Genero il TTS del nome "${card.name}"...`);
  const ttsPath = await synthesizeTtsFile(card.name, {
    dir: workDir,
    label: "TTS del nome",
    apiKey: ttsApiKey,
    voice: ttsVoice,
    languageCode: ttsLanguage,
    pitch: ttsPitch,
    speakingRate: ttsSpeakingRate,
  });

  const sequence = soundFirst ? [soundPath, ttsPath] : [ttsPath, soundPath];
  const inputs = [];
  const audioChains = [];

  sequence.forEach((file, position) => {
    inputs.push("-i", file);
    const pad = gap > 0 ? `,apad=pad_dur=${gap}` : "";
    audioChains.push(
      `[${position + 1}:a]aresample=44100:async=1,` +
        `aformat=sample_fmts=fltp:channel_layouts=stereo${pad}[a${position}]`
    );
  });

  const concatInputs = sequence.map((_, position) => `[a${position}]`).join("");
  const filter =
    `[0:v]${videoScaleFilter(size)}[vout];` +
    audioChains.join(";") +
    `;${concatInputs}concat=n=${sequence.length}:v=0:a=1[aout]`;

  const segmentPath = join(workDir, `segment-${String(index + 1).padStart(3, "0")}.mp4`);
  runFfmpeg(
    [
      "-loop", "1",
      "-framerate", String(fps),
      "-i", imagePath,
      ...inputs,
      "-filter_complex", filter,
      "-map", "[vout]",
      "-map", "[aout]",
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-tune", "stillimage",
      "-pix_fmt", "yuv420p",
      "-r", String(fps),
      "-c:a", "aac",
      "-b:a", "128k",
      "-ar", "44100",
      "-ac", "2",
      "-shortest",
      "-movflags", "+faststart",
      segmentPath,
    ],
    `🎬 Creo il segmento ${index + 1}: "${card.name}"`
  );

  return { path: segmentPath, card, index };
}

async function concatVideoSegments(segmentPaths, outputPath, workDir) {
  const listPath = join(workDir, "concat-list.txt");
  const list = segmentPaths
    .map((segment) => `file '${segment.replace(/'/g, "'\\''")}'`)
    .join("\n");
  writeFileSync(listPath, `${list}\n`);

  runFfmpeg(
    [
      "-f", "concat",
      "-safe", "0",
      "-i", listPath,
      "-c", "copy",
      "-movflags", "+faststart",
      outputPath,
    ],
    "🎞️  Unisco tutti i segmenti in un unico video..."
  );
}

// ── Selezione delle card per il video ─────────────────────────────────────────
// "1,3,5-7" → [0, 2, 4, 5, 6]. Accetta anche "all"/"tutte" (gestito dal chiamante).
function parseCardSelection(answer, total) {
  const picked = [];
  const seen = new Set();
  const tokens = String(answer)
    .split(/[,\s]+/)
    .map((token) => token.trim())
    .filter(Boolean);

  for (const token of tokens) {
    const range = token.match(/^(\d+)-(\d+)$/);
    let numbers;
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start > end) {
        throw new Error(
          `Intervallo non valido: "${token}" (usa ad esempio 2-5).`
        );
      }
      numbers = Array.from({ length: end - start + 1 }, (_, i) => start + i);
    } else {
      numbers = [Number(token)];
    }

    for (const number of numbers) {
      if (!Number.isInteger(number) || number < 1 || number > total) {
        throw new Error(
          `Selezione non valida: "${token}" (inserisci numeri da 1 a ${total}).`
        );
      }
      if (!seen.has(number)) {
        seen.add(number);
        picked.push(number - 1);
      }
    }
  }

  if (picked.length === 0) {
    throw new Error("Nessuna card selezionata.");
  }
  return picked;
}

// Risolve --cards "Leone,Tigre" (nomi o UUID) mantenendo l'ordine richiesto.
function resolveCardSelection(cards, refs, flagName) {
  const selected = [];
  const seen = new Set();
  const missing = [];

  for (const ref of refs) {
    let card = cards.find((entry) => entry.id === ref);

    if (!card) {
      const matches = cards.filter(
        (entry) => foldName(entry.name) === foldName(ref)
      );
      if (matches.length > 1) {
        throw new Error(
          `${flagName}: più card si chiamano "${ref}":\n` +
            matches
              .map((entry) => `  - ${entry.name} (${entry.id})`)
              .join("\n") +
            "\nUsa l'UUID della card per sceglierla."
        );
      }
      card = matches[0];
    }

    if (!card) {
      missing.push(ref);
      continue;
    }
    if (!seen.has(card.id)) {
      seen.add(card.id);
      selected.push(card);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `${flagName}: card non trovate: ${missing.join(", ")}.\n` +
        "Card disponibili:\n" +
        cards.map((entry) => `  - ${entry.name}`).join("\n")
    );
  }

  return selected;
}

async function promptCardSelection(cards, category) {
  if (!process.stdin.isTTY) {
    throw new Error(
      '--select-cards richiede un terminale interattivo. Usa --cards "Nome1,Nome2".'
    );
  }

  console.log(`\nCard in ${describeCategory(category)}:`);
  cards.forEach((card, index) => {
    console.log(`  ${String(index + 1).padStart(2, " ")}. ${card.name}`);
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const answer = (
        await rl.question(
          '\nQuali card vuoi? es. "1,3,5-7" (invio = tutte): '
        )
      ).trim();
      if (!answer || /^(a|all|tutte|\*)$/i.test(answer)) return cards;
      try {
        return parseCardSelection(answer, cards.length).map(
          (index) => cards[index]
        );
      } catch (err) {
        console.error(`⚠️  ${err.message}`);
      }
    }
  } finally {
    rl.close();
  }
}

async function runVideo(flags) {
  const categoryRef = selectedCategoryRef(flags);
  if (!categoryRef) {
    throw new Error('Parametro mancante: --category <uuid_categoria|nome>');
  }

  const ttsApiKey = cleanCredential(
    flagValue(flags, "google-tts-key") ||
      flagValue(flags, "tts-key") ||
      process.env.GOOGLE_TTS_API_KEY
  );
  if (!ttsApiKey) {
    throw new Error(
      "GOOGLE_TTS_API_KEY mancante per il text-to-speech. " +
        "Impostala nell'ambiente o passa --google-tts-key <key>."
    );
  }
  const ttsLanguage =
    flagValue(flags, "lang") ||
    process.env.GOOGLE_TTS_LANGUAGE_CODE ||
    GOOGLE_TTS_DEFAULT_LANGUAGE;
  // Una sola voce per tutto il video: se non indicata, ne pesca una a caso.
  const ttsVoice = pickTtsVoice(
    flagValue(flags, "voice") || process.env.GOOGLE_TTS_VOICE || null
  ).name;
  const ttsPitch = optionalNumber(process.env.GOOGLE_TTS_PITCH) ?? 0;
  const ttsSpeakingRate =
    optionalNumber(process.env.GOOGLE_TTS_SPEAKING_RATE) ?? 1;

  const outDir = resolve(flagValue(flags, "out") || join(process.cwd(), "videos"));
  const perCard = Boolean(flags["per-card"]);
  const size = (flagValue(flags, "size") || DEFAULT_VIDEO_SIZE).toLowerCase();
  if (!/^\d{2,5}x\d{2,5}$/.test(size)) {
    throw new Error(`--size non valido: ${size} (usa ad esempio 1080x1080)`);
  }

  const fps = Number(flagValue(flags, "fps") || DEFAULT_VIDEO_FPS);
  if (!Number.isFinite(fps) || fps <= 0 || fps > 60) {
    throw new Error(`--fps non valido: ${flagValue(flags, "fps")} (1-60)`);
  }

  const gap = Number(flagValue(flags, "gap") || 0);
  if (!Number.isFinite(gap) || gap < 0) {
    throw new Error(`--gap non valido: ${flagValue(flags, "gap")} (secondi >= 0)`);
  }

  const order = (flagValue(flags, "order") || "created").toLowerCase();
  if (!["created", "name"].includes(order)) {
    throw new Error(`--order non valido: ${order} (usa "created" o "name")`);
  }

  const audioOrder = (flagValue(flags, "audio-order") || "name-first").toLowerCase();
  if (!["name-first", "sound-first"].includes(audioOrder)) {
    throw new Error(
      `--audio-order non valido: ${audioOrder} (usa "name-first" o "sound-first")`
    );
  }

  const rawLimit = flagValue(flags, "limit");
  const limit = rawLimit === null ? null : Number(rawLimit);
  if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
    throw new Error(`--limit non valido: ${rawLimit} (intero > 0)`);
  }

  const cardRefs = splitFlagList(flagValue(flags, "cards"));
  const selectCards = Boolean(flags["select-cards"]);
  if (selectCards && cardRefs.length > 0) {
    throw new Error(
      'Usa solo uno tra --select-cards e --cards "Nome1,Nome2".'
    );
  }

  logParams("📋 Parametri video:", {
    category: categoryRef,
    out: outDir,
    perCard,
    size,
    fps,
    gap,
    order,
    audioOrder,
    googleTts: "GOOGLE_TTS_API_KEY configurata",
    ttsVoice,
    ttsLanguage,
    ttsPitch,
    ttsSpeakingRate,
    limit,
    cards: selectCards
      ? "selezione interattiva"
      : cardRefs.length > 0
        ? cardRefs
        : "tutte",
    apiKey: "configurata",
  });

  const { token } = await connect();
  console.error("Carico categorie e card...");
  const categories = await fetchCategories(token);
  const category = resolveCategory(categories, categoryRef, "--category");

  let cards = (await fetchCards(token)).filter(
    (card) => card.category_id === category.id
  );
  if (order === "name") {
    cards.sort((a, b) => String(a.name).localeCompare(String(b.name), "it"));
  }

  if (cards.length === 0) {
    throw new Error(`Nessuna card trovata in ${describeCategory(category)}.`);
  }

  if (cardRefs.length > 0) {
    // L'ordine del video segue l'elenco passato a --cards.
    cards = resolveCardSelection(cards, cardRefs, "--cards");
  } else if (selectCards) {
    cards = await promptCardSelection(cards, category);
  }
  if (cards.length === 0) {
    throw new Error("Nessuna card selezionata.");
  }

  if (limit !== null) cards = cards.slice(0, limit);

  console.log(
    `\n🎬 Creo il video per ${describeCategory(category)} (${cards.length} card)`
  );

  mkdirSync(outDir, { recursive: true });
  const workDir = join(
    tmpdir(),
    `soundpad-video-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  mkdirSync(workDir, { recursive: true });

  const singleSelectedCard =
    !perCard && cards.length === 1 ? cards[0] : null;
  const rawBaseName = safeFileName(
    flagValue(flags, "name") ||
      (singleSelectedCard
        ? singleSelectedCard.name.toLowerCase()
        : slugify(category.name)),
    "categoria"
  );
  const baseName = flags["no-timestamp"]
    ? rawBaseName
    : `${rawBaseName}-${fileTimestamp()}`;
  const results = [];
  const failures = [];

  try {
    for (const [index, card] of cards.entries()) {
      console.log(`\n── Card ${index + 1}/${cards.length}: "${card.name}" ──`);
      try {
        const segment = await buildCardSegment({
          card,
          index,
          size,
          fps,
          soundFirst: audioOrder === "sound-first",
          gap,
          workDir,
          ttsApiKey,
          ttsVoice,
          ttsLanguage,
          ttsPitch,
          ttsSpeakingRate,
        });
        results.push(segment);
      } catch (err) {
        failures.push({ card, message: err.message });
        console.warn(`⚠️  Salto "${card.name}": ${err.message}`);
      }
    }

    if (results.length === 0) {
      throw new Error("Nessun segmento video generato: tutte le card sono fallite.");
    }

    if (perCard) {
      for (const { path, card, index } of results) {
        const fileName = `${baseName}-${String(index + 1).padStart(2, "0")}-${safeFileName(
          card.name,
          "card"
        )}.mp4`;
        const dest = join(outDir, fileName);
        copyFileSync(path, dest);
        console.log(`✅ Video card salvato: ${dest}`);
      }
    } else {
      const outputPath = join(outDir, `${baseName}.mp4`);
      await concatVideoSegments(
        results.map((result) => result.path),
        outputPath,
        workDir
      );
      console.log(`\n✅ Video creato: ${outputPath}`);
    }

    if (failures.length > 0) {
      console.warn(`\n⚠️  Card saltate (${failures.length}):`);
      for (const failure of failures) {
        console.warn(`  - ${failure.card.name}: ${failure.message}`);
      }
    }
    console.log(
      `\nRiepilogo: ${results.length} card incluse, ${failures.length} saltate.`
    );
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {}
  }
}

// ── Help ──────────────────────────────────────────────────────────────────────
function helpColorsEnabled() {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") return true;
  return Boolean(process.stdout.isTTY) && process.env.TERM !== "dumb";
}

function paintHelp(code, text) {
  return `\x1b[${code}m${text}\x1b[0m`;
}

// Colora l'aiuto senza duplicare gli escape ANSI dentro il template: ogni riga
// viene classificata (titolo, sezione, flag, variabile, comando, commento).
function colorizeHelp(text) {
  if (!helpColorsEnabled()) return text;

  return text
    .split("\n")
    .map((line) => {
      if (/^\s*─+$/.test(line)) return paintHelp("2", line);
      if (line.startsWith("Sound Pad CLI")) return paintHelp("1;36", line);
      if (/^[A-Z0-9 '()/.,-]+$/.test(line)) return paintHelp("1;35", line);
      if (/^\S.*:$/.test(line)) return paintHelp("1;36", line);

      const numbered = line.match(/^(\d+\. Comando:)(.*)$/);
      if (numbered) {
        return paintHelp("1", numbered[1]) + paintHelp("36", numbered[2]);
      }

      // I commenti vanno prima dei flag: contengono esempi come --input.
      const comment = line.match(/^(\s+)(#.*)$/);
      if (comment) return comment[1] + paintHelp("2", comment[2]);

      const envVar = line.match(/^(\s+)([A-Z][A-Z0-9_]+)(\s{2,}.*)$/);
      if (envVar) return envVar[1] + paintHelp("32", envVar[2]) + envVar[3];

      const groupCommand = line.match(
        /^(\s{2})(cards|categories)\s+([a-z][a-z0-9-]*)(\s{2,}.*)$/
      );
      if (groupCommand) {
        return (
          groupCommand[1] +
          paintHelp("32", `${groupCommand[2]} ${groupCommand[3]}`) +
          groupCommand[4]
        );
      }

      const command = line.match(/^(\s{2})([a-z][a-z0-9-]+)(\s{2,}.*)$/);
      if (command) {
        return command[1] + paintHelp("32", command[2]) + command[3];
      }

      // Nelle righe di esempio colora tutti i flag e il comando CLI.
      return line
        .replace(/(--[A-Za-z0-9-]+)/g, (match) => paintHelp("33", match))
        .replace(/node upload-card\.js/g, (match) => paintHelp("36", match));
    })
    .join("\n");
}

function printHelp() {
  console.log(colorizeHelp(`
Sound Pad CLI — gestione e generazione card con AI, Google TTS e Supabase

Uso:
  node upload-card.js <gruppo> <comando> [opzioni]
  node upload-card.js <comando-storico> [opzioni]

Comandi disponibili:
  cards list        Elenca le card (default se scrivi solo "cards")
  cards add         Crea una card da prompt, video, audio o immagine
  cards move        Sposta card tra categorie personali o verso una pubblica
  cards delete      Elimina una card da DB e Storage
  cards video       Crea un video locale da una categoria Supabase
  categories list   Elenca le categorie (default se scrivi solo "categories")
  categories add    Crea una nuova categoria e imposta CAT
  categories delete Elimina una categoria pubblica (solo con --public)
  help              Mostra questo manuale d'aiuto

Alias:
  cards ls / cards rm / cards mv / cards create / cards upload
  categories ls / categories create / categories rm
  upload, move-card, delete-card, create-category, delete-category, list-cards, list-categories

────────────────────────────────────────────────────────────────────────────────
ESEMPI PER OGNI COMANDO
────────────────────────────────────────────────────────────────────────────────

1. Comando: categories list (Elenco categorie)
  # Elenca ID, icona, nome e numero card di tutte le tue categorie
  SUPABASE_PASSWORD=*** node upload-card.js categories list

  # Stampa in formato JSON
  SUPABASE_PASSWORD=*** node upload-card.js categories list --json

  # Solo categorie pubbliche (usa la anon key, senza login) o tutte:
  node upload-card.js categories list --public
  node upload-card.js categories list --all

2. Comando: categories add (Creazione categoria)
  # Crea una nuova categoria specificando nome ed emoji.
  # L'UUID viene salvato in .soundpad-cat.env e diventa il valore di CAT
  # usato dai comandi successivi quando --category viene omesso.
  SUPABASE_PASSWORD=*** node upload-card.js categories add --name "Strumenti" --emoji "🎺"

  # Crea una categoria con emoji predefinita (📁)
  SUPABASE_PASSWORD=*** node upload-card.js categories add --name "Natura"

  # Imposta CAT anche nella shell corrente (eval):
  eval "$(SUPABASE_PASSWORD=*** node upload-card.js categories add --name "Natura" --export)"

  # Categoria pubblica (richiede SUPABASE_SERVICE_ROLE_KEY):
  SUPABASE_SERVICE_ROLE_KEY=*** node upload-card.js categories add --public \\
    --name "Cucina" --emoji "🍳" --slug cucina --sort-order 10
  SUPABASE_SERVICE_ROLE_KEY=*** node upload-card.js categories delete --public \\
    --slug cucina --dry-run
  SUPABASE_SERVICE_ROLE_KEY=*** node upload-card.js categories delete --public \\
    --slug cucina --force

3. Comando: cards list (Elenco card)
  # Elenca tutte le card dell'utente in tutte le categorie
  SUPABASE_PASSWORD=*** node upload-card.js cards list

  # Elenca le card di una specifica categoria (per nome o UUID)
  SUPABASE_PASSWORD=*** node upload-card.js cards list --category "Animali"
  SUPABASE_PASSWORD=*** node upload-card.js cards list --category <uuid_categoria|nome> --json

  # Solo card pubbliche (anon key, senza login) oppure personali + pubbliche:
  node upload-card.js cards list --public
  node upload-card.js cards list --all

4. Comando: cards move (Sposta card tra categorie)
  # Sposta una card per nome (confronto senza maiuscole/accenti)
  SUPABASE_PASSWORD=*** node upload-card.js cards move \\
    --name "Leone" --to "Animali"

  # Sposta più card in una volta (nomi separati da virgola)
  SUPABASE_PASSWORD=*** node upload-card.js cards move \\
    --names "Leone,Tigre,Orso" --to "Animali"

  # Sposta per UUID (uno o più separati da virgola)
  SUPABASE_PASSWORD=*** node upload-card.js cards move \\
    --ids <uuid1>,<uuid2> --to <uuid_categoria>

  # Disambigua con --from se lo stesso nome esiste in più categorie
  SUPABASE_PASSWORD=*** node upload-card.js cards move \\
    --name "Albero" --from "Natura" --to "Alfabeto"

  # Sposta tutte le card di una categoria in un'altra
  SUPABASE_PASSWORD=*** node upload-card.js cards move \\
    --all --from "Animali" --to "Dinosauri"

  # Mostra cosa verrebbe spostato senza modificare nulla
  SUPABASE_PASSWORD=*** node upload-card.js cards move \\
    --names "Leone,Tigre" --to "Animali" --dry-run

  # Sposta una card personale in una categoria pubblica (service role):
  SUPABASE_PASSWORD=*** SUPABASE_SERVICE_ROLE_KEY=*** \
    node upload-card.js cards move --public \\
    --name "Michelino" --to animals --dry-run
  SUPABASE_PASSWORD=*** SUPABASE_SERVICE_ROLE_KEY=*** \
    node upload-card.js cards move --public \\
    --name "Michelino" --to animals

5. Comando: cards delete (Eliminazione card da DB e Storage)
  # Elimina una card per ID (rimuove il record da DB e i file da card-images/card-sounds)
  SUPABASE_PASSWORD=*** node upload-card.js cards delete --id <uuid_card>

  # Simula l'eliminazione per nome senza cancellare nulla (--dry-run)
  SUPABASE_PASSWORD=*** node upload-card.js cards delete --name "Leone" --dry-run

  # Elimina una card per nome, filtrando per categoria
  SUPABASE_PASSWORD=*** node upload-card.js cards delete --name "Leone" --category "Animali"

  # Elimina tutte le card corrispondenti a quel nome
  SUPABASE_PASSWORD=*** node upload-card.js cards delete --name "Gatto" --all

  # Card pubblica (richiede SUPABASE_SERVICE_ROLE_KEY):
  SUPABASE_SERVICE_ROLE_KEY=*** node upload-card.js cards delete --public \\
    --name "Leone" --category animals --dry-run
  SUPABASE_SERVICE_ROLE_KEY=*** node upload-card.js cards delete --public \\
    --name "Leone" --category animals

6. Comando: cards add (Creazione e caricamento card)
  # A) Da PROMPT con AI (voce Google TTS + Immagine Nano Banana):
  GEMINI_API_KEY=*** GOOGLE_TTS_API_KEY=*** node upload-card.js cards add \\
    --prompt "Leone" \\
    --additional-info "un maestoso leone che ruggisce nella savana al tramonto" \\
    --category <uuid_categoria|nome>

  # B) Da PROMPT in modalità MUSICA con Google Lyria 3.5:
  GEMINI_API_KEY=*** node upload-card.js cards add \\
    --prompt "Chitarra" \\
    --additional-info "una chitarra acustica di legno con note musicali colorate" \\
    --audio-mode music \\
    --seconds 20 \\
    --category <uuid_categoria|nome>

  # C) Da PROMPT in modalità EFFETTI: il nome della card è letto da Google TTS,
  #    mentre ElevenLabs Sound Effects genera solo l'effetto:
  GEMINI_API_KEY=*** GOOGLE_TTS_API_KEY=*** ELEVENLABS_API_KEY=*** node upload-card.js cards add \\
    --name "Tuono" \\
    --prompt "Un tuono lontano durante un temporale" \\
    --additional-info "pioggia intensa, atmosfera cinematografica" \\
    --audio-mode effects \\
    --seconds 8 \\
    --category <uuid_categoria|nome>

  # D) Da FILE VIDEO (estrae traccia audio WebM + fotogramma centrale):
  SUPABASE_PASSWORD=*** node upload-card.js cards add \\
    --input video.mp4 --start 10 --end 25 \\
    --name "Leone" --category <uuid_categoria|nome>

  # E) Da FILE AUDIO e IMMAGINE già pronti:
  SUPABASE_PASSWORD=*** node upload-card.js cards add \\
    --input audio.m4a --start 0 --end 15 \\
    --image foto.jpg --name "Leone" --category <uuid_categoria|nome>

  # F) Card pubblica in una categoria pubblica (service role):
  GEMINI_API_KEY=*** SUPABASE_SERVICE_ROLE_KEY=*** node upload-card.js cards add --public \\
    --name "Fragola" --prompt "una fragola matura su un tavolo bianco" \\
    --category frutta

7. Comando: cards video (Video locale da una categoria Supabase)
  # Scarica tutte le card della categoria, genera il TTS del nome e monta
  # per ogni card: immagine fissa + [TTS nome][audio della card].
  # I segmenti vengono uniti in un unico video con cambio immagine a fine audio.
  # Il nome del file include data e ora (es. animali-2026-11-27_15-42-10.mp4),
  # così più esecuzioni in batch non si sovrascrivono.
  SUPABASE_PASSWORD=*** node upload-card.js cards video \\
    --category "Animali" --out ./videos

  # Un video separato per ogni card (invece di un unico montaggio)
  SUPABASE_PASSWORD=*** node upload-card.js cards video \\
    --category "Animali" --per-card --out ./videos

  # Scegli a terminale quali card includere (elenco numerato; invio = tutte)
  SUPABASE_PASSWORD=*** node upload-card.js cards video \\
    --category "Animali" --select-cards --out ./videos

  # Solo alcune card, nell'ordine indicato (nomi o UUID separati da virgola)
  SUPABASE_PASSWORD=*** node upload-card.js cards video \\
    --category "Animali" --cards "Leone,Tigre,Gatto" --out ./videos

  # Ordine audio inverso (prima il suono della card, poi il nome) e pausa di 0.4s
  SUPABASE_PASSWORD=*** node upload-card.js cards video \\
    --category <uuid_categoria|nome> --audio-order sound-first --gap 0.4

  # Formato verticale e nome file personalizzato
  SUPABASE_PASSWORD=*** node upload-card.js cards video \\
    --category "Animali" --size 1080x1920 --name animali

8. Comando: help (Aiuto)
  node upload-card.js help

────────────────────────────────────────────────────────────────────────────────
PARAMETRI D'AMBIENTE E FLAG GLOBALI
────────────────────────────────────────────────────────────────────────────────
Variabili d'ambiente:
  SUPABASE_URL        URL del progetto Supabase
  SUPABASE_ANON_KEY   Chiave anon per i contenuti pubblici (lettura senza login)
  SUPABASE_PASSWORD   Password dell'account Supabase (richiesta per comandi remoti)
  SUPABASE_EMAIL      Email dell'account Supabase
  SUPABASE_SERVICE_ROLE_KEY  Solo per creare/eliminare contenuti pubblici; mai nel browser
  GEMINI_API_KEY      API key AI Studio per immagini Nano Banana e musica Lyria
  GOOGLE_TTS_API_KEY  API key Google Cloud Text-to-Speech (voce delle card)
  GOOGLE_TTS_VOICE    Voce fissa o FEMALE/MALE [default: casuale a ogni card]
  GOOGLE_TTS_LANGUAGE_CODE  Lingua della voce [default: it-IT]
  GOOGLE_TTS_PITCH    Pitch in semitoni (-20..20) [default: casuale -2..2]
  GOOGLE_TTS_SPEAKING_RATE  Velocità (0.25..4) [default: casuale 0.92..1.08]
  ELEVENLABS_API_KEY  API Key ElevenLabs per --audio-mode effects
  ELEVENLABS_TOKEN    Alias supportato per ELEVENLABS_API_KEY
  CAT                 Categoria corrente per add/move/delete/video (non per cards list)

Flag cards list:
  --category <uuid|nome>    Filtra le card per categoria (accetta anche slug pubblico)
  --public                  Mostra solo le card pubbliche (senza login)
  --all                     Mostra card personali e pubbliche
  --json                    Stampa in JSON

Flag categories list:
  --public                  Mostra solo le categorie pubbliche (senza login)
  --all                     Mostra categorie personali e pubbliche
  --json                    Stampa in JSON

Flag categories add:
  --name "Nome"             Nome della categoria (obbligatorio)
  --emoji <emoji>           Emoji della categoria [default: 📁]
  --public                  Crea in soundpad_public_categories (service role)
  --slug <slug>             Slug pubblico, normalizzato in minuscolo
  --sort-order <n>          Ordinamento pubblico [default: 0]
  --export                  Stampa export CAT=... (o PUBLIC_CAT=... con --public)
  --json                    Stampa la categoria creata in JSON

Flag categories delete:
  --public                  Obbligatorio: elimina una categoria pubblica
  --id <uuid>               Categoria per UUID
  --slug <slug>             Categoria per slug pubblico
  --name "Nome"             Categoria per nome
  --force                   Elimina anche le card e i loro asset
  --dry-run                 Mostra cosa verrebbe eliminato senza eseguire

Flag cards add:
  --prompt <testo>          Titolo/messaggio principale della card (es. "Gatto")
  --additional-info <info>  Dettagli aggiuntivi per guidare l'AI (es. "gatto rosso sul divano")
  --audio-mode <tipo>       voice (Google TTS), music (Google Lyria 3.5) o effects (nome Google TTS + ElevenLabs) [default: voice]
  --music-model lyria-3.5   Unico modello disponibile per la musica [default: lyria-3.5]
  --seconds <n>             Durata audio; music: taglio opzionale, effects: solo l'effetto (0.5-30s)
  --google-tts-key <key>    Chiave Google Cloud TTS (o GOOGLE_TTS_API_KEY)
  --voice <nome|FEMALE|MALE>
                            Voce Google TTS [default: casuale a ogni card]
  --lang <codice>           Lingua Google TTS [default: it-IT]
  --pitch <semitoni>        Pitch Google TTS (-20..20) [default: casuale -2..2]
  --speaking-rate <n>       Velocità Google TTS (0.25..4) [default: casuale 0.92..1.08]
  --elevenlabs-key <key>    Chiave ElevenLabs (o ELEVENLABS_API_KEY / ELEVENLABS_TOKEN)
  --name <nome>             Nome della card (default: testo del prompt)
  --category <uuid|nome>    UUID o nome della categoria Supabase [default: CAT]
  --public                  Crea nella tabella pubblica con SUPABASE_SERVICE_ROLE_KEY

Log diagnostici:
  Richieste HTTP, parametri Google/ElevenLabs/TTS/Supabase e comandi ffmpeg sono stampati su stderr.
  Chiavi API, token e password vengono redatti automaticamente.

Flag cards move:
  --to <uuid|nome>          Categoria di destinazione (obbligatorio)
  --from <uuid|nome>        Categoria di partenza (consigliato, obbligatorio con --all)
  --id <uuid>               Sposta una card per ID
  --ids <uuid1,uuid2,...>   Sposta più card per ID (separati da virgola)
  --name "Nome"             Sposta una card per nome
  --names "A,B,C"           Sposta più card per nome (separati da virgola)
  --all                     Sposta tutte le card di --from
  --public                  Destinazione pubblica: copia asset in public/<card_uuid>/,
                            inserisce in soundpad_public_cards e rimuove la card personale
  --dry-run                 Mostra cosa verrebbe spostato senza modificare nulla
  --json                    Stampa l'esito (o il piano) in JSON

Flag cards delete:
  --id <uuid>               ID della card da cancellare
  --name "Nome"             Nome della card da cancellare
  --category <uuid|nome>    Filtra per categoria se ci sono più card con lo stesso nome
  --public                  Elimina da soundpad_public_cards (service role)
  --all                     Cancella tutte le card trovate con quel nome
  --dry-run                 Mostra cosa verrebbe cancellato senza eseguire

Flag cards video:
  --category <uuid|nome>    Categoria Supabase da trasformare in video (obbligatorio)
  --out <dir>               Cartella di destinazione [default: ./videos]
  --name <nome>             Nome base del file, senza estensione; data e ora
                            vengono aggiunte in fondo [default: nome della card
                            se è una sola, altrimenti nome categoria]
  --no-timestamp            Non aggiunge data e ora al nome del file
  --per-card                Crea un video separato per ogni card
  --cards "A,B"             Includi solo le card indicate (nomi o UUID, separati
                            da virgola); l'ordine del video segue questo elenco
  --select-cards            Mostra le card della categoria e chiedi quali includere
                            (es. "1,3,5-7"; invio = tutte)
  --size <WxH>              Risoluzione del video [default: 1080x1080]
  --fps <n>                 Frame rate del video [default: 30]
  --order created|name      Ordine delle card [default: created]
  --audio-order name-first|sound-first
                            Ordine audio: prima il TTS del nome o prima il suono
                            della card [default: name-first]
  --gap <secondi>           Pausa di silenzio dopo ogni audio [default: 0]
  --limit <n>               Limita il video alle prime n card
  --google-tts-key <key>    Chiave Google Cloud TTS (o GOOGLE_TTS_API_KEY)
  --voice <nome|FEMALE|MALE>
                            Voce del video [default: una voce casuale per tutto il video]
  --lang <codice>           Lingua Google TTS [default: it-IT]
`.trim()));
}

// ── Main ──────────────────────────────────────────────────────────────────────
// Struttura in stile Docker: gruppo (cards/categories) + verbo.
const COMMAND_GROUPS = {
  cards: {
    defaultCommand: "cards-list",
    commands: {
      list: "cards-list",
      ls: "cards-list",
      add: "cards-add",
      create: "cards-add",
      upload: "cards-add",
      move: "cards-move",
      mv: "cards-move",
      delete: "cards-delete",
      rm: "cards-delete",
      remove: "cards-delete",
      video: "video",
      help: "help",
    },
  },
  categories: {
    defaultCommand: "categories-list",
    commands: {
      list: "categories-list",
      ls: "categories-list",
      add: "categories-add",
      create: "categories-add",
      delete: "categories-delete",
      rm: "categories-delete",
      remove: "categories-delete",
      help: "help",
    },
  },
};

// I comandi storici restano funzionanti come alias.
const LEGACY_COMMAND_ALIASES = {
  upload: "cards-add",
  "add-card": "cards-add",
  "create-card": "cards-add",
  "list-cards": "cards-list",
  "move-card": "cards-move",
  move: "cards-move",
  mv: "cards-move",
  "delete-card": "cards-delete",
  delete: "cards-delete",
  remove: "cards-delete",
  "remove-card": "cards-delete",
  "list-categories": "categories-list",
  "add-category": "categories-add",
  "create-category": "categories-add",
  "delete-category": "categories-delete",
  "remove-category": "categories-delete",
  "make-video": "video",
  "category-video": "video",
  video: "video",
};

async function main() {
  const argv = process.argv.slice(2);
  let command = "cards-add"; // Comando predefinito: cards add (storicamente upload).
  let tokens = argv;

  if (argv.length > 0 && !argv[0].startsWith("-")) {
    const first = argv[0];
    const rest = argv.slice(1);

    if (COMMAND_GROUPS[first]) {
      const group = COMMAND_GROUPS[first];
      const subcommand = rest.length > 0 && !rest[0].startsWith("-")
        ? rest[0]
        : null;

      if (subcommand === null) {
        command = group.defaultCommand;
        tokens = rest;
      } else {
        command = group.commands[subcommand];
        tokens = rest.slice(1);
        if (!command) {
          console.error(`Comando sconosciuto: ${first} ${subcommand}`);
          printHelp();
          process.exit(1);
        }
      }
    } else {
      command = LEGACY_COMMAND_ALIASES[first] || first;
      tokens = rest;
    }
  }

  const flags = parseFlags(tokens);

  if (flags.help || flags.h || command === "help") {
    printHelp();
    return;
  }

  logParams("⚙️ Comando CLI:", { command, tokens, flags });

  switch (command) {
    case "cards-add":
      await runUpload(flags);
      break;
    case "cards-list":
      await runCards(flags);
      break;
    case "cards-move":
      await runMoveCard(flags);
      break;
    case "cards-delete":
      await runDeleteCard(flags);
      break;
    case "categories-list":
      await runCategories(flags);
      break;
    case "categories-add":
      await runCreateCategory(flags);
      break;
    case "categories-delete":
      await runDeleteCategory(flags);
      break;
    case "video":
      await runVideo(flags);
      break;
    default:
      console.error(`Comando sconosciuto: ${command}`);
      printHelp();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(`\n❌ Errore: ${err.message}`);
  process.exit(1);
});

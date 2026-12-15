"use strict";

const fs = require("node:fs");
const path = require("node:path");
const axios = require("axios");
const { spawn } = require("node:child_process");

// Fixed HTTPS origin: never send an API key to a user-supplied host.
const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const KEY_FILE = path.join(__dirname, "key.json");
const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";
// Groq retired the Llama 3.3 and Llama 3.1 endpoints for free/developer plans.
// Alternatives are selected only when the primary model returns HTTP 404.
const PREFERRED_CHAT_MODELS = [
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
  "qwen/qwen3.8-27b",
];
let verifiedModel = null;
const DEFAULT_TRANSCRIPTION_MODEL = "whisper-large-v3-turbo";
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

function getGroqApiKey() {
  const env = process.env.GROQ_API_KEY?.trim();
  if (env && !env.startsWith("YOUR_")) return env;
  try {
    const config = JSON.parse(fs.readFileSync(KEY_FILE, "utf8"));
    const key = config.groqApiKey || config.groq_api_key;
    return typeof key === "string" && key.trim() && !key.startsWith("YOUR_") ? key.trim() : "";
  } catch {
    return "";
  }
}

function groqError(error) {
  // Mark errors so the WhatsApp client knows both providers were attempted.
  error.groqFallback = true;
  return error;
}

function getSelectedGroqModel() {
  return process.env.GROQ_MODEL?.trim() || verifiedModel || DEFAULT_GROQ_MODEL;
}

// The official model endpoint helps recover when an unconfigured default is
// unavailable. Never show the key, and do not choose audio or guardrail models.
async function listGroqChatModels({ get = axios.get } = {}) {
  const key = getGroqApiKey();
  if (!key) throw groqError(new Error("GROQ_API_KEY_MISSING"));
  const response = await get(GROQ_BASE_URL + "/models", {
    headers: { Authorization: "Bearer " + key },
    timeout: 15000,
  });
  if (!Array.isArray(response.data?.data)) throw new Error("GROQ_BAD_MODEL_LIST");
  const available = new Set(response.data.data
    .map((item) => item?.id)
    .filter((id) => typeof id === "string"));
  return PREFERRED_CHAT_MODELS.filter((id) => available.has(id));
}

async function generateGroqReply(text, history = [], prompt = "", {
  voiceReply = false,
  image,
  post = axios.post,
  get = axios.get,
} = {}) {
  const key = getGroqApiKey();
  if (!key) throw groqError(new Error("GROQ_API_KEY_MISSING"));
  const explicitModel = image ? process.env.GROQ_VISION_MODEL?.trim() : process.env.GROQ_MODEL?.trim();
  const model = image ? (explicitModel || "qwen/qwen3.8-27b") : getSelectedGroqModel();
  const messages = [
    { role: "system", content: String(prompt) +
      "\nDefault response language: Roman Urdu (Urdu written in the Latin alphabet). Reply in natural Roman Urdu regardless of the input language, unless the user explicitly requests another language or script. Keep code, proper names, and requested quotations in their original form." +
      (voiceReply ? "\nGive a complete explanation of every part of the question, with relevant reasoning, examples and steps where useful. Match depth to the question; keep greetings short but do not shorten detailed questions to one or two sentences. This overrides general brevity preferences, not safety or factual accuracy. Use natural prose suitable for spoken audio in one voice note, without unnecessary repetition or markdown." : "") },
    ...history.filter((item) => typeof item?.content === "string" &&
      ["user", "assistant"].includes(item.role))
      .slice(-20).map(({ role, content }) => ({ role, content })),
    { role: "user", content: image ? [
      { type: "text", text: String(text) },
      { type: "image_url", image_url: { url: `data:${image.mimeType};base64,${image.data}` } },
    ] : String(text) },
  ];
  const request = async (candidate) => {
    const response = await post(GROQ_BASE_URL + "/chat/completions", {
      model: candidate, messages, max_completion_tokens: voiceReply ? 4096 : 700,
    }, {
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      timeout: voiceReply
        ? Math.min(90000, Math.max(3000, Number(process.env.GROQ_VOICE_TIMEOUT_MS) || Number(process.env.GROQ_TIMEOUT_MS) || 45000))
        : Math.min(60000, Math.max(3000, Number(process.env.GROQ_TIMEOUT_MS) || 18000)),
    });
    const answer = response.data?.choices?.[0]?.message?.content;
    if (typeof answer !== "string" || !answer.trim()) throw new Error("GROQ_EMPTY_RESPONSE");
    return answer.trim();
  };

  try {
    return await request(model);
  } catch (error) {
    // A configured GROQ_MODEL is an explicit user choice: never override it.
    // Only try alternative chat models for the auto-selected default's HTTP 404.
    if (image || explicitModel || error.response?.status !== 404) throw groqError(error);
    let alternatives;
    try {
      alternatives = (await listGroqChatModels({ get }))
        .filter((candidate) => candidate !== model);
    } catch {
      // Keep the original 404, rather than hide it behind a model-list failure.
      throw groqError(error);
    }
    for (const candidate of alternatives) {
      try {
        const answer = await request(candidate);
        verifiedModel = candidate; // Avoid repeated 404 attempts for future messages.
        return answer;
      } catch (retryError) {
        if (retryError.response?.status !== 404) throw groqError(retryError);
      }
    }
    throw groqError(error);
  }
}

function isGeminiSafetyBlock(error) {
  if (error?.geminiSafetyBlocked) return true;
  if (/(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|content.policy)/i.test(String(error?.response?.data?.error?.message || ""))) return true;
  return /(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII)/i.test(error?.geminiFinishReason || "");
}
function shouldFallbackToGroq(error) {
  if (!getGroqApiKey() || isGeminiSafetyBlock(error)) return false;
  // User input errors should not be re-sent to another provider.
  if (["VOICE_TOO_LARGE", "VOICE_EMPTY_AUDIO", "VOICE_UNSUPPORTED_FORMAT", "IMAGE_TOO_LARGE", "IMAGE_UNSUPPORTED_FORMAT", "IMAGE_EMPTY", "IMAGE_INVALID", "VOICE_EMPTY_REPLY", "VOICE_OUTPUT_TOO_LARGE"].includes(error?.message)) return false;
  if ([400, 413, 422].includes(error?.response?.status)) return false;
  // A model-level no-speech or malformed/incomplete response should be retried by Whisper.
  // Only reject invalid input before sending it to another provider.
  return true;
}

async function transcribeGroqVoiceNote(audioBuffer, mimeType, {
  fetchImpl = globalThis.fetch,
} = {}) {
  const key = getGroqApiKey();
  if (!key) throw groqError(new Error("GROQ_API_KEY_MISSING"));
  if (!Buffer.isBuffer(audioBuffer) || !audioBuffer.length) throw groqError(new Error("VOICE_EMPTY_AUDIO"));
  if (audioBuffer.length > MAX_AUDIO_BYTES) throw groqError(new Error("VOICE_TOO_LARGE"));
  const extension = String(mimeType || "").includes("ogg") ? "ogg" :
    String(mimeType || "").includes("webm") ? "webm" :
    String(mimeType || "").includes("m4a") ? "m4a" : "wav";
  const form = new FormData();
  form.append("file", new Blob([audioBuffer], { type: mimeType || "audio/ogg" }), "voice." + extension);
  form.append("model", process.env.GROQ_TRANSCRIPTION_MODEL?.trim() || DEFAULT_TRANSCRIPTION_MODEL);
  form.append("response_format", "json");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetchImpl(GROQ_BASE_URL + "/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: "Bearer " + key },
      body: form,
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = new Error("GROQ_TRANSCRIPTION_FAILED");
      error.response = { status: response.status };
      throw error;
    }
    const result = await response.json();
    const transcript = typeof result.text === "string" ? result.text.trim() : "";
    if (!transcript) throw new Error("VOICE_NO_SPEECH");
    return transcript;
  } catch (error) {
    throw groqError(error);
  } finally {
    clearTimeout(timeout);
  }
}

// Orpheus accepts at most 200 characters per request. Split at word boundaries
// where possible, then join PCM samples, not entire WAV files.
const GROQ_TTS_CHARS = 200;
const GROQ_TTS_MAX_CHUNKS = 40;
const GROQ_TTS_MAX_WAV = 16 * 1024 * 1024;

function splitSpeech(text) {
  const chunks = [];
  let rest = text.trim();
  while (rest.length) {
    if (chunks.length >= GROQ_TTS_MAX_CHUNKS) throw new Error("GROQ_TTS_UNSUPPORTED_LENGTH");
    let cut = Math.min(rest.length, GROQ_TTS_CHARS);
    if (cut < rest.length) {
      const prefix = rest.slice(0, cut);
      const boundary = Math.max(prefix.lastIndexOf(" "), prefix.lastIndexOf("\n"), prefix.lastIndexOf("\t"));
      if (boundary >= 40) cut = boundary;
      // Never split a UTF-16 surrogate pair.
      if (/[\uD800-\uDBFF]$/.test(rest.slice(0, cut))) cut--;
    }
    const part = rest.slice(0, cut).trim();
    if (part) chunks.push(part);
    rest = rest.slice(cut).trimStart();
  }
  if (!chunks.length) throw new Error("VOICE_EMPTY_REPLY");
  return chunks;
}

// Some WAV encoders cannot seek back to finalize the length fields.
// Only repair known streaming sentinels, never arbitrary truncated chunks.
function repairStreamingWav(audio) {
  if (audio.length < 44 || audio.toString("ascii", 0, 4) !== "RIFF" ||
      audio.toString("ascii", 8, 12) !== "WAVE") return audio;
  const sentinel = size => size === 0 || size === 0xffffffff || size >= 0x7fff0000;
  const wav = Buffer.from(audio);
  const riff = wav.readUInt32LE(4);
  if (sentinel(riff)) wav.writeUInt32LE(wav.length - 8, 4);
  const end = wav.readUInt32LE(4) + 8;
  if (end > wav.length) return audio;
  for (let pos = 12; pos + 8 <= end;) {
    const size = wav.readUInt32LE(pos + 4);
    if (wav.toString("ascii", pos, pos + 4) === "data" && sentinel(size)) {
      wav.writeUInt32LE(end - pos - 8, pos + 4);
      break;
    }
    if (pos + 8 + size > end) return audio;
    pos += 8 + size + (size % 2);
  }
  return wav;
}

// Decode other valid WAV encodings into canonical mono signed 16-bit PCM.
// The input is explicitly WAV; never interpret arbitrary JSON or HTML as audio.
function decodeGroqWav(wav, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-xerror",
      "-f", "wav", "-i", "pipe:0", "-vn", "-ac", "1", "-ar", "24000",
      "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1"],
      { stdio: ["pipe", "pipe", "pipe"], shell: false });
    let done = false, total = 0;
    const buffers = [];
    function finish(error, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL"); finish(new Error("GROQ_TTS_AUDIO_DECODE_TIMEOUT"));
    }, Math.max(1, Math.min(15000, timeoutMs)));
    child.on("error", error => finish(new Error(error.code === "ENOENT" ?
      "VOICE_FFMPEG_NOT_INSTALLED" : "GROQ_TTS_AUDIO_DECODE_FAILED")));
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.stdout.on("data", chunk => {
      if (done) return;
      total += chunk.length;
      if (total + 44 > GROQ_TTS_MAX_WAV) {
        child.kill("SIGKILL"); finish(new Error("VOICE_OUTPUT_TOO_LARGE"));
      } else buffers.push(chunk);
    });
    child.on("close", code => {
      if (code !== 0 || !total || total % 2) {
        finish(new Error("GROQ_TTS_AUDIO_DECODE_FAILED")); return;
      }
      const fmt = Buffer.alloc(16);
      fmt.writeUInt16LE(1, 0); fmt.writeUInt16LE(1, 2);
      fmt.writeUInt32LE(24000, 4); fmt.writeUInt32LE(48000, 8);
      fmt.writeUInt16LE(2, 12); fmt.writeUInt16LE(16, 14);
      finish(null, { fmt, samples: Buffer.concat(buffers, total) });
    });
    child.stdin.end(wav);
  });
}

function makePcmWav(fmt, samples, total) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(total + 36, 4);
  header.write("WAVEfmt ", 8); header.writeUInt32LE(16, 16);
  fmt.copy(header, 20);
  header.write("data", 36); header.writeUInt32LE(total, 40);
  return Buffer.concat([header, ...samples], total + 44);
}

async function normalizeGroqAudio(audio, timeoutMs) {
  if (audio.length < 44 || audio.toString("ascii", 0, 4) !== "RIFF" ||
      audio.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("GROQ_TTS_INVALID_AUDIO (expected RIFF/WAVE; bytes=" + audio.length + ")");
  }
  const wav = repairStreamingWav(audio);
  try { return readPcmWav(wav); }
  catch (error) {
    try { return await decodeGroqWav(wav, timeoutMs); }
    catch (failure) {
      if (failure.message === "VOICE_FFMPEG_NOT_INSTALLED" ||
          failure.message === "VOICE_OUTPUT_TOO_LARGE") throw failure;
      throw new Error("GROQ_TTS_INVALID_AUDIO (bytes=" + audio.length +
        ", riffSize=" + audio.readUInt32LE(4) + ", decode=" + failure.message + ")");
    }
  }
}

function readPcmWav(wav) {
  if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" ||
      wav.toString("ascii", 8, 12) !== "WAVE") throw new Error("GROQ_TTS_INVALID_AUDIO");
  const end = wav.readUInt32LE(4) + 8;
  if (end > wav.length || end < 44) throw new Error("GROQ_TTS_INVALID_AUDIO");
  let fmt, samples;
  for (let pos = 12; pos + 8 <= end;) {
    const name = wav.toString("ascii", pos, pos + 4);
    const length = wav.readUInt32LE(pos + 4);
    const next = pos + 8 + length;
    if (next > end) throw new Error("GROQ_TTS_INVALID_AUDIO");
    if (name === "fmt " && !fmt) fmt = wav.subarray(pos + 8, next);
    if (name === "data" && !samples) samples = wav.subarray(pos + 8, next);
    pos = next + (length % 2);
  }
  if (!fmt || fmt.length < 16 || !samples?.length ||
      fmt.readUInt16LE(0) !== 1 || fmt.readUInt16LE(14) !== 16) throw new Error("GROQ_TTS_INVALID_AUDIO");
  const channels = fmt.readUInt16LE(2);
  const rate = fmt.readUInt32LE(4);
  const align = fmt.readUInt16LE(12);
  if (!channels || !rate || align !== channels * 2 ||
      fmt.readUInt32LE(8) !== rate * align || samples.length % align) throw new Error("GROQ_TTS_INVALID_AUDIO");
  return { fmt: fmt.subarray(0, 16), samples };
}

async function synthesizeGroqSpeech(text, { post = axios.post } = {}) {
  const key = getGroqApiKey();
  if (!key) throw groqError(new Error("GROQ_API_KEY_MISSING"));
  const input = String(text || "").trim();
  const configuredModel = process.env.GROQ_TTS_MODEL?.trim();
  // Script routing is not language detection: Arabic-script Urdu is not
  // guaranteed to sound natural on a Saudi Arabic model.
  const model = configuredModel && configuredModel !== "auto" ? configuredModel :
    (/\p{Script=Arabic}/u.test(input) ? "canopylabs/orpheus-arabic-saudi" : "canopylabs/orpheus-v1-english");
  const arabic = model === "canopylabs/orpheus-arabic-saudi";
  const voice = process.env.GROQ_TTS_VOICE?.trim() || (arabic ? "noura" : "autumn");
  if (!arabic && /[^\p{Script=Latin}\p{Mark}\p{Number}\p{Punctuation}\p{Symbol}\s]/u.test(input)) {
    throw new Error("GROQ_TTS_UNSUPPORTED_LANGUAGE");
  }
  if (arabic && /[^\p{Script=Arabic}\p{Mark}\p{Number}\p{Punctuation}\p{Symbol}\s]/u.test(input)) {
    throw new Error("GROQ_TTS_UNSUPPORTED_LANGUAGE");
  }
  const chunks = splitSpeech(input);
  const deadline = Date.now() + 120000;
  const samples = [];
  let format, total = 0;
  for (const chunk of chunks) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("GROQ_TTS_TIMEOUT");
    const result = await post(GROQ_BASE_URL + "/audio/speech", {
      model, voice, input: chunk, response_format: "wav",
    }, {
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      responseType: "arraybuffer", timeout: Math.min(25000, remaining), maxContentLength: 8 * 1024 * 1024,
    });
    const audio = Buffer.from(result.data);
    if (audio.length > 8 * 1024 * 1024) throw new Error("VOICE_OUTPUT_TOO_LARGE");
    const part = await normalizeGroqAudio(audio, deadline - Date.now());
    if (format && !format.equals(part.fmt)) throw new Error("GROQ_TTS_AUDIO_FORMAT_MISMATCH");
    format = part.fmt;
    total += part.samples.length;
    if (total + 44 > GROQ_TTS_MAX_WAV) throw new Error("VOICE_OUTPUT_TOO_LARGE");
    samples.push(part.samples);
  }
  return makePcmWav(format, samples, total);
}

function describeGroqError(error) {
  const status = error?.response?.status;
  const key = getGroqApiKey();
  let data = error?.response?.data;
  if (Buffer.isBuffer(data) || data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    const bytes = Buffer.isBuffer(data) ? data : data instanceof ArrayBuffer ? Buffer.from(data) :
      Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    data = bytes.length <= 65536 ? bytes.toString("utf8") : null;
  }
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { data = null; }
  }
  const detail = data?.error || data;
  const providerCode = typeof detail?.code === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(detail.code) ? detail.code : "";
  const raw = (providerCode ? "[" + providerCode + "] " : "") +
    String(typeof detail?.message === "string" ? detail.message : error?.message || "Unknown error");
  let clean = key ? raw.split(key).join("[REDACTED]") : raw;
  clean = clean.replace(/\bgsk_[A-Za-z0-9_-]{12,}/g, "[REDACTED]").replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]").replace(/[\r\n\t]+/g, " ");
  return (status ? "HTTP " + status + ": " : "") + clean.slice(0, 240);
}

module.exports = {
  GROQ_BASE_URL, getGroqApiKey, generateGroqReply, listGroqChatModels, getSelectedGroqModel,
  transcribeGroqVoiceNote, synthesizeGroqSpeech, shouldFallbackToGroq, describeGroqError,
};
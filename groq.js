"use strict";

const fs = require("node:fs");
const path = require("node:path");
const axios = require("axios");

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

// Groq Orpheus supports English and Saudi Arabic, not general multilingual TTS.
// Preserve a full text reply if the backup cannot speak it without truncation.
async function synthesizeGroqSpeech(text, { post = axios.post } = {}) {
  const key = getGroqApiKey();
  if (!key) throw groqError(new Error("GROQ_API_KEY_MISSING"));
  const model = process.env.GROQ_TTS_MODEL?.trim() || "canopylabs/orpheus-v1-english";
  const arabic = model === "canopylabs/orpheus-arabic-saudi";
  const voice = process.env.GROQ_TTS_VOICE?.trim() || (arabic ? "noura" : "autumn");
  const input = String(text || "").trim();
  if (!input || Array.from(input).length > 200) throw new Error("GROQ_TTS_UNSUPPORTED_LENGTH");
  if (!arabic && /[^\p{Script=Latin}\p{Number}\p{Punctuation}\p{Symbol}\s]/u.test(input)) {
    throw new Error("GROQ_TTS_UNSUPPORTED_LANGUAGE");
  }
  const result = await post(GROQ_BASE_URL + "/audio/speech", {
    model, voice, input, response_format: "wav",
  }, {
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    responseType: "arraybuffer", timeout: 25000, maxContentLength: 8 * 1024 * 1024,
  });
  const audio = Buffer.from(result.data);
  if (audio.length > 8 * 1024 * 1024 || audio.length < 44 ||
      audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("GROQ_TTS_INVALID_AUDIO");
  }
  return audio;
}

function describeGroqError(error) {
  const status = error?.response?.status;
  const key = getGroqApiKey();
  const raw = String(error?.response?.data?.error?.message || error?.message || "Unknown error");
  let clean = key ? raw.split(key).join("[REDACTED]") : raw;
  clean = clean.replace(/\bgsk_[A-Za-z0-9_-]{12,}/g, "[REDACTED]");
  return (status ? "HTTP " + status + ": " : "") + clean.slice(0, 240);
}

module.exports = {
  GROQ_BASE_URL, getGroqApiKey, generateGroqReply, listGroqChatModels, getSelectedGroqModel,
  transcribeGroqVoiceNote, synthesizeGroqSpeech, shouldFallbackToGroq, describeGroqError,
};
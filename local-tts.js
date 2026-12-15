"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const MAX_WAV_BYTES = 16 * 1024 * 1024;

// Default to an English or Urdu female-sounding variant. Arabic-script
// language detection is deliberately conservative: use an explicit voice
// for Arabic, Persian, or other languages rather than assuming Urdu.
function selectVoice(text, configured = process.env.LOCAL_TTS_VOICE) {
  const voice = configured?.trim();
  if (voice && voice !== "auto") {
    if (!/^[a-zA-Z0-9_+-]{1,64}$/.test(voice)) throw new Error("LOCAL_TTS_INVALID_VOICE");
    return voice;
  }
  return /\p{Script=Arabic}/u.test(text) ? "ur+f3" :
    /\p{Script=Devanagari}/u.test(text) ? "hi+f3" : "en+f3";
}

function normalizeWav(wav) {
  // eSpeak stdout has a streaming RIFF/data size sentinel. Its PCM payload
  // is complete once the subprocess exits. Fix the sizes before FFmpeg reads it.
  if (wav.length <= 44 || wav.toString("ascii", 0, 4) !== "RIFF" ||
      wav.toString("ascii", 8, 16) !== "WAVEfmt " ||
      wav.readUInt32LE(16) !== 16 || wav.readUInt16LE(20) !== 1 ||
      wav.readUInt16LE(22) !== 1 || wav.readUInt16LE(34) !== 16 ||
      wav.toString("ascii", 36, 40) !== "data" || (wav.length - 44) % 2) {
    throw new Error("LOCAL_TTS_INVALID_WAV");
  }
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

async function synthesizeLocalSpeech(answer, { spawnImpl = spawn } = {}) {
  const text = String(answer || "").trim();
  if (!text) throw new Error("VOICE_EMPTY_REPLY");
  if (Buffer.byteLength(text, "utf8") > 64000) throw new Error("VOICE_OUTPUT_TOO_LARGE");
  const voice = selectVoice(text);
  const speed = Math.min(250, Math.max(100, Math.round(Number(process.env.LOCAL_TTS_SPEED) || 155)));
  const timeoutMs = Math.min(120000, Math.max(3000, Number(process.env.LOCAL_TTS_TIMEOUT_MS) || 60000));
  const command = process.env.LOCAL_TTS_BIN?.trim() || "espeak-ng";
  return runSpeech(command, ["--stdin", "--stdout", "-v", voice, "-s", String(speed)], text, timeoutMs, spawnImpl);
}

function selectPiperModel(text, env = process.env) {
  const language = env.PIPER_TTS_LANGUAGE?.trim().toLowerCase() || "auto";
  if (!["auto", "ur", "en"].includes(language)) throw new Error("PIPER_TTS_INVALID_LANGUAGE");
  if (/\p{Script=Devanagari}/u.test(text)) throw new Error("PIPER_TTS_UNSUPPORTED_LANGUAGE");
  const urdu = language === "ur" || (language === "auto" && /\p{Script=Arabic}/u.test(text));
  const directory = path.resolve(env.PIPER_MODEL_DIR || path.join(__dirname, "piper-models"));
  return path.resolve(urdu ? (env.PIPER_URDU_MODEL || path.join(directory, "ur_PK-aegis_female-medium.onnx"))
    : (env.PIPER_ENGLISH_MODEL || path.join(directory, "en_US-lessac-medium.onnx")));
}

async function synthesizePiperSpeech(answer, { spawnImpl = spawn, exists = fs.existsSync } = {}) {
  const text = String(answer || "").trim();
  if (!text) throw new Error("VOICE_EMPTY_REPLY");
  if (Buffer.byteLength(text, "utf8") > 64000) throw new Error("VOICE_OUTPUT_TOO_LARGE");
  const model = selectPiperModel(text);
  if (!exists(model) || !exists(model + ".json")) throw new Error("PIPER_TTS_MODEL_MISSING");
  const python = process.env.PIPER_PYTHON?.trim() || path.join(__dirname, ".piper-venv", "bin", "python");
  const timeoutMs = Math.min(300000, Math.max(5000, Number(process.env.PIPER_TTS_TIMEOUT_MS) || 120000));
  const speed = Math.min(1.5, Math.max(0.7, Number(process.env.PIPER_LENGTH_SCALE) || 1.0));
  return runSpeech(python, [path.join(__dirname, "scripts", "piper-voice.py"), model, String(speed)],
    text, timeoutMs, spawnImpl, "PIPER_TTS");
}

function selectIndicLanguage(text) {
  return /\p{Script=Arabic}/u.test(text) ? "ur" :
    /\p{Script=Devanagari}/u.test(text) ? "hi" : "en";
}

// A single heavy model process at a time avoids exhausting laptop RAM.
let indicTail = Promise.resolve();
async function synthesizeIndicSpeech(answer, { spawnImpl = spawn, exists = fs.existsSync } = {}) {
  const text = String(answer || "").trim();
  if (!text) throw new Error("VOICE_EMPTY_REPLY");
  if (Buffer.byteLength(text, "utf8") > 64000) throw new Error("VOICE_OUTPUT_TOO_LARGE");
  const python = process.env.INDIC_TTS_PYTHON?.trim() || path.join(__dirname, ".indic-venv", "bin", "python");
  if (!exists(python)) throw new Error("INDIC_TTS_NOT_INSTALLED");
  const language = selectIndicLanguage(text);
  const timeoutMs = Math.min(1800000, Math.max(10000, Number(process.env.INDIC_TTS_TIMEOUT_MS) || 900000));
  const job = indicTail.then(() => runSpeech(python, [
    path.join(__dirname, "scripts", "indic-voice.py"), language
  ], text, timeoutMs, spawnImpl, "INDIC_TTS"));
  indicTail = job.catch(() => {});
  return job;
}

function runSpeech(command, args, text, timeoutMs, spawnImpl, prefix = "LOCAL_TTS") {
  return new Promise((resolve, reject) => {
    let child;
    try {
      // No shell, text never appears in the command line or a file.
      child = spawnImpl(command, args, {
        stdio: ["pipe", "pipe", "pipe"], shell: false,
      });
    } catch (error) { reject(new Error(prefix + "_START_FAILED", { cause: error })); return; }
    let done = false, total = 0;
    const buffers = [];
    const finish = (error, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(prefix + "_TIMEOUT"));
    }, timeoutMs);
    child.on("error", error => finish(new Error(error.code === "ENOENT" ?
      prefix + "_NOT_INSTALLED" : prefix + "_START_FAILED")));
    child.stdout.on("data", chunk => {
      if (done) return;
      total += chunk.length;
      if (total > MAX_WAV_BYTES) {
        child.kill("SIGKILL");
        finish(new Error("VOICE_OUTPUT_TOO_LARGE"));
      } else buffers.push(chunk);
    });
    child.stderr.resume(); // Never log potentially private answer content.
    child.stdin.on("error", () => {
      child.kill("SIGKILL");
      finish(new Error(prefix + "_INPUT_FAILED"));
    });
    child.on("close", code => {
      if (done) return;
      if (code !== 0) { finish(new Error(prefix + "_FAILED")); return; }
      try { finish(null, normalizeWav(Buffer.concat(buffers, total))); }
      catch (error) { finish(error); }
    });
    child.stdin.end(text, "utf8");
  });
}

module.exports = { synthesizeLocalSpeech, synthesizePiperSpeech, synthesizeIndicSpeech, selectIndicLanguage, selectPiperModel, selectVoice, normalizeWav };

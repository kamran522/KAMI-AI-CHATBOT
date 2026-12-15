"use strict";

const { spawn } = require("node:child_process");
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
  return new Promise((resolve, reject) => {
    let child;
    try {
      // No shell, text never appears in the command line or a file.
      child = spawnImpl(command, ["--stdin", "--stdout", "-v", voice, "-s", String(speed)], {
        stdio: ["pipe", "pipe", "pipe"], shell: false,
      });
    } catch (error) { reject(new Error("LOCAL_TTS_START_FAILED", { cause: error })); return; }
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
      finish(new Error("LOCAL_TTS_TIMEOUT"));
    }, timeoutMs);
    child.on("error", error => finish(new Error(error.code === "ENOENT" ?
      "LOCAL_TTS_NOT_INSTALLED" : "LOCAL_TTS_START_FAILED")));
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
      finish(new Error("LOCAL_TTS_INPUT_FAILED"));
    });
    child.on("close", code => {
      if (done) return;
      if (code !== 0) { finish(new Error("LOCAL_TTS_FAILED")); return; }
      try { finish(null, normalizeWav(Buffer.concat(buffers, total))); }
      catch (error) { finish(error); }
    });
    child.stdin.end(text, "utf8");
  });
}

module.exports = { synthesizeLocalSpeech, selectVoice, normalizeWav };

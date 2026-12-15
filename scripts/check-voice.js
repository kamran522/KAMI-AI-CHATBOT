"use strict";

// Test the speech service and WhatsApp audio conversion without logging or
// persisting your API key, the generated WAV, or chat messages.
const { synthesizeVoiceReply, describeGeminiError } = require("../kami");
const { wavToWhatsAppVoiceNote } = require("../voice");

async function main() {
  const started = Date.now();
  let stage = "Speech synthesis";
  try {
    let provider = "unknown";
    const wav = await synthesizeVoiceReply(process.argv.slice(2).join(" ") || "Hello. KAMI voice replies are working.", {
      onProvider: name => { provider = name; },
    });
    const ttsMs = Date.now() - started;
    stage = "FFmpeg OGG/Opus conversion";
    const ogg = await wavToWhatsAppVoiceNote(wav);
    console.log("VOICE CHECK PASSED");
    console.log(`Speech provider: ${provider}; TTS: ${ttsMs} ms; WhatsApp OGG/Opus: ${Date.now() - started - ttsMs} ms`);
    console.log(`Generated ${ogg.length} bytes of audio (not saved to disk).`);
  } catch (error) {
    console.error(`VOICE CHECK FAILED at ${stage}: ${describeGeminiError(error)}`);
    const status = error?.response?.status;
    if (error.message?.startsWith("INDIC_TTS_"))
      console.error("Check the Indic neural engine installation: bash scripts/setup-indic.sh");
    else if (error.message === "PIPER_TTS_UNSUPPORTED_LANGUAGE")
      console.error("Hindi requires the Indic neural engine: VOICE_TTS_PROVIDER=indic");
    else if (error.message?.startsWith("PIPER_TTS_"))
      console.error("Check Piper installation and models: bash scripts/setup-piper.sh");
    else if (error.message === "LOCAL_TTS_NOT_INSTALLED")
      console.error("Install eSpeak NG: sudo apt-get install -y espeak-ng");
    else if (error.message?.startsWith("LOCAL_TTS_"))
      console.error("Check the installed local voice, LOCAL_TTS_VOICE and LOCAL_TTS_BIN.");
    else if (error.message === "GEMINI_API_KEY_MISSING" || status === 401 || status === 403)
      console.error("Check GEMINI_API_KEY or key.json, and whether the key has access to the TTS model.");
    else if (status === 404)
      console.error("Verify GEMINI_TTS_MODEL and whether that model is available to your API key.");
    else if (status === 429)
      console.error("Speech model quota/rate limit reached. Check Gemini usage and billing.");
    else if (["ECONNABORTED", "ETIMEDOUT"].includes(error.code))
      console.error("Speech request timed out. Try VOICE_TTS_TIMEOUT_MS=35000, then test again.");
    else if (error.message === "VOICE_FFMPEG_NOT_INSTALLED")
      console.error("Install ffmpeg: sudo apt-get install -y ffmpeg");
    else if (stage === "FFmpeg OGG/Opus conversion")
      console.error("Check the ffmpeg build: ffmpeg -encoders | grep libopus");
    else
      console.error("Check the error above and the Gemini TTS model's availability.");
    process.exitCode = 1;
  }
}

if (require.main === module) main().catch((error) => {
  console.error("Voice diagnostic failed:", describeGeminiError(error));
  process.exitCode = 1;
});
module.exports = { main };

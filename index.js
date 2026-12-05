"use strict";

const BOT_NAME = "KAMI AI CHAT BOT";
const OWNER_NAME = "Kamran Hasil";
const OWNER_PHONE = "923395267262";
const SESSION_NAME = "kami-ai-session";

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
} = require("@adiwajshing/baileys");
const pino = require("pino");
const qrcode = require("qrcode-terminal");
const {
  extractIncomingText, generateGeminiReply, splitReply, getSafeErrorReply,
  describeGeminiError, generateVoiceAnswer, synthesizeVoiceReply, getSpeechText,
  validateImageMetadata, generateImageReply,
} = require("./kami");
const { extractIncomingImage } = require("./image");
const { extractIncomingVoiceNote, validateVoiceNote, wavToWhatsAppVoiceNote } = require("./voice");

async function startKamiBot() {
  const { state, saveCreds } = await useMultiFileAuthState(`./${SESSION_NAME}`);
  let version;
  try {
    const result = await fetchLatestBaileysVersion();
    if (!result.error) version = result.version;
  } catch {
    console.warn("WhatsApp version lookup failed; using Baileys default.");
  }
  const retryMessages = new Map();
  const cacheKey = (key) => key?.remoteJid && key?.id ? `${key.remoteJid}:${key.id}` : null;
  const client = makeWASocket({
    logger: pino({ level: "silent" }),
    browser: [BOT_NAME, "Chrome", "120.0.0"],
    ...(version ? { version } : {}),
    auth: state,
    fireInitQueries: process.env.WA_FIRE_INIT_QUERIES !== "false",
    getMessage: async (key) => retryMessages.get(cacheKey(key)),
  });

  // Store only recently sent message payloads in memory for WhatsApp retries.
  async function sendAndRemember(...args) {
    const sent = await client.sendMessage(...args);
    const id = cacheKey(sent?.key);
    if (id && sent.message) {
      retryMessages.set(id, sent.message);
      if (retryMessages.size > 100) retryMessages.delete(retryMessages.keys().next().value);
    }
    return sent;
  }

  let syncTimer;
  let closed = false;
  // Responses are serialized per chat to keep conversation history in order.
  const pendingChats = new Map();
  // Prevent a repeated event from producing duplicate replies; bound memory usage.
  const recentMessages = new Set();

  client.ev.on("messages.upsert", (chatUpdate) => {
    if (closed) return;
    // "append" is old chat history being synchronized, not a new message.
    if (chatUpdate.type && chatUpdate.type !== "notify") return;
    for (const message of chatUpdate.messages || []) {
      const jid = message.key?.remoteJid;
      if (!jid || !message.message || message.key?.fromMe) continue;
      if (jid === "status@broadcast" || jid.endsWith("@broadcast") || jid.endsWith("@newsletter")) continue;

      const text = extractIncomingText(message.message);
      const voiceNote = extractIncomingVoiceNote(message.message);
      const image = extractIncomingImage(message.message);
      if (!text && !voiceNote && !image) continue;

      const messageId = message.key?.id;
      if (messageId) {
        const identifier = `${jid}:${messageId}`;
        if (recentMessages.has(identifier)) continue;
        recentMessages.add(identifier);
        if (recentMessages.size > 1000) recentMessages.delete(recentMessages.values().next().value);
      }

      const previous = pendingChats.get(jid) || Promise.resolve();
      const task = previous.catch(() => {}).then(async () => {
        try {
          let hasNotifiedRetry = false;
          const onRetry = async (retryError) => {
            console.warn("Gemini request failed temporarily; retrying:", describeGeminiError(retryError));
            // Voice-note conversations should contain audio replies only, not retry notices.
            if (voiceNote || hasNotifiedRetry) return;
            hasNotifiedRetry = true;
            try {
              await sendAndRemember(
                jid,
                { text: "🔄 Updating, please wait... I'm retrying your message." },
                { quoted: message }
              );
            } catch {
              console.warn("Could not send retry notification; continuing AI recovery.");
            }
          };

          if (voiceNote) {
            const mimeType = validateVoiceNote(voiceNote);
            // Keep media in memory, with Baileys handling expired media re-uploads.
            const startedDownloading = Date.now();
            const audio = await downloadMediaMessage(
              message, "buffer", {},
              { logger: pino({ level: "silent" }), reuploadRequest: client.updateMediaMessage }
            );
            const downloadedMs = Date.now() - startedDownloading;
            // Single multimodal request replaces separate transcription + reply calls.
            const startedGemini = Date.now();
            const answer = await generateVoiceAnswer(jid, audio, mimeType, { onRetry });
            const aiMs = Date.now() - startedGemini;

            let stage = "Gemini TTS";
            let stageStarted = Date.now();
            try {
              const startedSpeech = stageStarted;
              const wav = await synthesizeVoiceReply(answer, { onRetry });
              const ttsMs = Date.now() - startedSpeech;
              stage = "FFmpeg OGG/Opus encoding";
              stageStarted = Date.now();
              const startedEncoding = stageStarted;
              const ogg = await wavToWhatsAppVoiceNote(wav);
              const encodeMs = Date.now() - startedEncoding;
              stage = "WhatsApp audio delivery";
              stageStarted = Date.now();
              const startedSending = stageStarted;
              await sendAndRemember(
                jid,
                { audio: ogg, ptt: true, mimetype: "audio/ogg; codecs=opus" },
                { quoted: message }
              );
              console.info(
                `Voice-note timings (ms): download=${downloadedMs}, ai=${aiMs}, tts=${ttsMs}, ` +
                `encode=${encodeMs}, send=${Date.now() - startedSending}`
              );
              // Successful voice replies do not need duplicate text.
            } catch (voiceError) {
              console.error(
                `Voice reply failed at ${stage} (download=${downloadedMs}ms, ai=${aiMs}ms, stage=${Date.now() - stageStarted}ms):`,
                describeGeminiError(voiceError)
              );
              // Deliver the already-generated answer, without another AI request.
              for (const chunk of splitReply(answer)) {
                await sendAndRemember(jid, { text: chunk }, { quoted: message });
              }
            }
          } else if (image) {
            const mimeType = validateImageMetadata(image);
            const photo = await downloadMediaMessage(
              message, "buffer", {},
              { logger: pino({ level: "silent" }), reuploadRequest: client.updateMediaMessage }
            );
            const answer = await generateImageReply(jid, photo, mimeType, text, { onRetry });
            for (const chunk of splitReply(answer)) {
              await sendAndRemember(jid, { text: chunk }, { quoted: message });
            }
          } else {
            // Keep automatic text replies unchanged.
            const answer = await generateGeminiReply(jid, text, { onRetry });
            for (const chunk of splitReply(answer)) {
              await sendAndRemember(jid, { text: chunk }, { quoted: message });
            }
          }
        } catch (error) {
          console.error("Gemini auto-reply failed:", describeGeminiError(error));
          try {
            await sendAndRemember(jid, { text: getSafeErrorReply(error) }, { quoted: message });
          } catch (sendError) {
            console.error("Could not send error reply:", sendError.message);
          }
        }
      });
      pendingChats.set(jid, task);
      void task.finally(() => {
        if (pendingChats.get(jid) === task) pendingChats.delete(jid);
      });
    }
  });

  client.ev.on("creds.update", () => {
    Promise.resolve().then(saveCreds).catch(() => console.error("Could not persist WhatsApp credentials; check session directory permissions."));
  });
  client.ev.on("connection.update", async ({ connection, lastDisconnect, qr, receivedPendingNotifications }) => {
    if (receivedPendingNotifications === true) {
      clearTimeout(syncTimer);
      console.info("WhatsApp pending notification sync completed.");
    }
    if (qr) {
      console.log("Scan this QR code in WhatsApp > Linked Devices:");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      clearTimeout(syncTimer);
      if (receivedPendingNotifications !== true) {
        syncTimer = setTimeout(() => {
          if (client.ev.isBuffering?.()) {
            console.warn("WhatsApp event buffer still active after 45s; pending sync may be stuck. Check linked device before re-pairing.");
          }
        }, 45000);
        syncTimer.unref?.();
      }
      console.log(`${BOT_NAME} connected. Owner: ${OWNER_NAME}, WhatsApp: +${OWNER_PHONE}`);
      try {
        await sendAndRemember(`${OWNER_PHONE}@s.whatsapp.net`, {
          text: `${BOT_NAME} started!\nOwner: ${OWNER_NAME}\nWhatsApp: +${OWNER_PHONE}\nAuto-reply: ON (text, voice notes and images)`,
        });
      } catch (error) {
        console.error("Unable to send startup notification:", error.message);
      }
    }
    if (connection === "close") {
      if (closed) return;
      closed = true;
      clearTimeout(syncTimer);
      const reason = lastDisconnect?.error?.output?.statusCode;
      if ([DisconnectReason.loggedOut, DisconnectReason.badSession, DisconnectReason.connectionReplaced].includes(reason)) {
        console.error("Session ended or replaced. Please log in again if necessary.");
        return;
      }
      console.log("WhatsApp connection closed. Reconnecting...");
      const reconnect = (delay) => setTimeout(() => {
        startKamiBot().catch(() => {
          console.error("WhatsApp reconnect failed; retrying.");
          reconnect(Math.min(delay * 2, 60000));
        });
      }, delay);
      reconnect(2000);
    }
  });
  return client;
}

if (require.main === module) startKamiBot().catch(() => {
  console.error("WhatsApp startup failed; check configuration and session directory.");
  process.exitCode = 1;
});
module.exports = { startKamiBot };

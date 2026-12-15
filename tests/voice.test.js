"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const { spawnSync } = require("node:child_process");
const { extractIncomingVoiceNote, validateVoiceNote, wavToWhatsAppVoiceNote } = require("../voice");

function makeWav() {
  const frames = 1200; // 50 ms of mono silence at 24 kHz
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24);
  wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(frames * 2, 40);
  return wav;
}

function makeGeminiFixture(post, initialHistory = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "kami-voice-test-"));
  for (const file of ["kami.js", "custom_prompt.txt", "groq.js"]) {
    fs.copyFileSync(path.join(__dirname, "..", file), path.join(folder, file));
  }
  fs.writeFileSync(path.join(folder, "chat_history.json"), JSON.stringify(initialHistory));
  const originalLoad = Module._load;
  Module._load = function (name, ...args) {
    if (name === "axios") return { post };
    return originalLoad.call(this, name, ...args);
  };
  let api;
  try {
    api = require(path.join(folder, "kami.js"));
  } finally {
    Module._load = originalLoad;
  }
  return { api, cleanup: () => fs.rmSync(folder, { force: true, recursive: true }) };
}

async function withTestKey(callback) {
  const original = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "unit-test-key";
  try { await callback(); } finally {
    if (original === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = original;
  }
}

test("finds voice notes inside ephemeral and view-once wrappers but ignores audio files", () => {
  const note = { ptt: true, mimetype: "audio/ogg; codecs=opus", fileLength: "123" };
  assert.equal(extractIncomingVoiceNote({ audioMessage: note }), note);
  assert.equal(extractIncomingVoiceNote({ ephemeralMessage: { message: { audioMessage: note } } }), note);
  assert.equal(extractIncomingVoiceNote({ viewOnceMessageV2: { message: { audioMessage: note } } }), note);
  assert.equal(extractIncomingVoiceNote({ audioMessage: { ptt: false } }), null);
  assert.equal(extractIncomingVoiceNote({ conversation: "hi" }), null);
  assert.equal(validateVoiceNote(note), "audio/ogg");
  assert.throws(() => validateVoiceNote({ ...note, seconds: 181 }), /VOICE_TOO_LARGE/);
  assert.throws(() => validateVoiceNote({ ...note, fileLength: 9000000 }), /VOICE_TOO_LARGE/);
  assert.throws(() => validateVoiceNote({ ...note, mimetype: "application/pdf" }), /VOICE_UNSUPPORTED_FORMAT/);
});

test("transcription sends OGG as Gemini inline audio, without adding it to history", async () => {
  await withTestKey(async () => {
    const calls = [];
    const fixture = makeGeminiFixture(async (...args) => {
      calls.push(args);
      return { data: { candidates: [{ content: { parts: [{ text: "سلام" }] } }] } };
    });
    try {
      const result = await fixture.api.transcribeVoiceNote(Buffer.from("sound"), "audio/ogg");
      assert.equal(result, "سلام");
      assert.equal(calls.length, 1);
      assert.ok(calls[0][0].includes("/models/gemini-"));
      assert.equal(calls[0][1].contents[0].parts[1].inlineData.mimeType, "audio/ogg");
      assert.equal(calls[0][1].contents[0].parts[1].inlineData.data, Buffer.from("sound").toString("base64"));
      assert.equal(calls[0][2].headers["x-goog-api-key"], "unit-test-key");
      assert.deepEqual(fixture.api.readChatHistory(), {});
      await assert.rejects(fixture.api.transcribeVoiceNote(Buffer.alloc(0), "audio/ogg"), /VOICE_EMPTY_AUDIO/);
    } finally { fixture.cleanup(); }
  });
});

test("TTS requests speech through Interactions API and extracts WAV output", async () => {
  await withTestKey(async () => {
    const wav = makeWav();
    const calls = [];
    const fixture = makeGeminiFixture(async (...args) => {
      calls.push(args);
      return { data: { steps: [{ type: "model_output", content: [{ type: "audio", data: wav.toString("base64") }] }] } };
    });
    try {
      const result = await fixture.api.synthesizeVoiceReply("Hello");
      assert.deepEqual(result, wav);
      assert.equal(calls.length, 1);
      assert.ok(calls[0][0].endsWith("/v1beta/interactions"));
      assert.equal(calls[0][1].model, "gemini-3.8-flash-tts");
      assert.equal(calls[0][1].input[0].content[0].text, "Hello");
      assert.equal(calls[0][1].generation_config.speech_config[0].voice, "Kore");
      assert.equal(calls[0][1].response_format.type, "audio");
      assert.equal(calls[0][2].httpsAgent.keepAlive, true);
      assert.equal(fixture.api.getSpeechText("a".repeat(1200)), "a".repeat(1200));
    } finally { fixture.cleanup(); }
  });
});

test("OGG encoding produces a real WhatsApp-compatible Opus container", {
  skip: spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status !== 0,
}, async () => {
  const ogg = await wavToWhatsAppVoiceNote(makeWav());
  assert.equal(ogg.toString("ascii", 0, 4), "OggS");
  assert.match(ogg.toString("latin1"), /OpusHead/);
  await assert.rejects(wavToWhatsAppVoiceNote(Buffer.from("not a wav")), /VOICE_INVALID_WAV/);
});

function makeSocketFixture({ ttsFails = false, tooLarge = false } = {}) {
  const ev = new EventEmitter();
  const sent = [];
  let downloads = 0;
  const requests = [];
  const socket = {
    ev,
    updateMediaMessage: async () => {},
    sendMessage: async (jid, payload, opts) => { sent.push({ jid, payload, opts }); },
  };
  const oldLoad = Module._load;
  Module._load = function (name, ...args) {
    if (name === "@adiwajshing/baileys") return {
      default: () => socket,
      useMultiFileAuthState: async () => ({ state: {}, saveCreds: () => {} }),
      fetchLatestBaileysVersion: async () => ({ version: [1, 2, 3] }),
      DisconnectReason: { loggedOut: 401, badSession: 500, connectionReplaced: 440 },
      downloadMediaMessage: async () => { downloads++; return Buffer.from("voice bytes"); },
    };
    if (name === "pino") return () => ({ level: "silent" });
    if (name === "qrcode-terminal") return { generate: () => {} };
    if (name === "./voice") return {
      extractIncomingVoiceNote: (message) => message?.audioMessage?.ptt ? message.audioMessage : null,
      validateVoiceNote: (audio) => {
        if (tooLarge) throw new Error("VOICE_TOO_LARGE");
        return "audio/ogg";
      },
      wavToWhatsAppVoiceNote: async () => Buffer.from("OggS voice"),
    };
    if (name === "./kami") return {
      extractIncomingText: (msg) => msg.conversation || "",
      generateVoiceAnswer: async (jid, audio, mimeType, options) => {
        requests.push({ jid, text: "spoken question", audio, mimeType, options });
        return "The spoken answer";
      },
      generateTextReply: async (jid, text, options) => {
        requests.push({ jid, text, options });
        return "The spoken answer";
      },
      synthesizeVoiceReply: async () => {
        if (ttsFails) throw new Error("VOICE_TTS_ERROR");
        return makeWav();
      },
      getSpeechText: (answer) => answer,
      splitReply: (answer) => [answer],
      describeGeminiError: () => "safe error",
      getSafeErrorReply: (error) => error.message,
    };
    return oldLoad.call(this, name, ...args);
  };
  let index;
  try {
    const filename = path.join(__dirname, "..", "index.js");
    delete require.cache[require.resolve(filename)];
    index = require(filename);
  } finally {
    Module._load = oldLoad;
  }
  return { index, ev, sent, requests, getDownloads: () => downloads };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test("voice note gets a ptt=true audio response, and text messages still receive text", async () => {
  const fixture = makeSocketFixture();
  await fixture.index.startKamiBot();
  const voice = { key: { remoteJid: "1@s.whatsapp.net", id: "1" }, message: { audioMessage: { ptt: true } } };
  const text = { key: { remoteJid: "2@s.whatsapp.net", id: "2" }, message: { conversation: "hello" } };
  fixture.ev.emit("messages.upsert", { type: "notify", messages: [voice, text] });
  await flush();
  assert.equal(fixture.getDownloads(), 1);
  assert.equal(fixture.sent.length, 2);
  const outgoingVoice = fixture.sent.find((m) => m.jid === "1@s.whatsapp.net");
  assert.equal(outgoingVoice.payload.ptt, true);
  assert.equal(outgoingVoice.payload.mimetype, "audio/ogg; codecs=opus");
  assert.ok(Buffer.isBuffer(outgoingVoice.payload.audio));
  assert.equal(outgoingVoice.opts.quoted, voice);
  assert.equal(fixture.sent.find((m) => m.jid === "2@s.whatsapp.net").payload.text, "The spoken answer");
  assert.deepEqual(fixture.requests.map((r) => r.text).sort(), ["hello", "spoken question"]);
  assert.equal(fixture.requests.find((r) => r.text === "spoken question").mimeType, "audio/ogg");
});

test("TTS failures return the generated text answer; oversized voice is never downloaded", async () => {
  const a = makeSocketFixture({ ttsFails: true });
  await a.index.startKamiBot();
  a.ev.emit("messages.upsert", { type: "notify", messages: [
    { key: { remoteJid: "3@s.whatsapp.net", id: "1" }, message: { audioMessage: { ptt: true } } },
  ] });
  await flush();
  assert.equal(a.sent.length, 1);
  assert.equal(a.sent[0].payload.text, "The spoken answer");
  assert.equal(a.requests.length, 1);

  const b = makeSocketFixture({ tooLarge: true });
  await b.index.startKamiBot();
  b.ev.emit("messages.upsert", { type: "notify", messages: [
    { key: { remoteJid: "4@s.whatsapp.net", id: "1" }, message: { audioMessage: { ptt: true } } },
  ] });
  await flush();
  assert.equal(b.getDownloads(), 0);
  assert.equal(b.sent.length, 1);
  assert.match(b.sent[0].payload.text, /VOICE_TOO_LARGE/);
});

test("voice requests use a short context window and reuse the Gemini HTTPS connection", async () => {
  await withTestKey(async () => {
    const history = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: "message-" + i,
    }));
    const calls = [];
    const fixture = makeGeminiFixture(async (...args) => {
      calls.push(args);
      return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify({
        transcript: "hello", answer: "Hi there!",
      }) }] } }] } };
    }, { "voice-chat": history });

    try {
      const answer = await fixture.api.generateVoiceAnswer("voice-chat", Buffer.from("sound"), "audio/ogg");
      assert.equal(answer, "Hi there!");
      assert.equal(calls.length, 1);
      assert.equal(calls[0][1].contents.length, 9); // 8 earlier turns plus voice note
      assert.equal(calls[0][1].contents[0].parts[0].text, "message-12");
      assert.equal(calls[0][2].httpsAgent.keepAlive, true);
      assert.equal(fixture.api.getSpeechText("x".repeat(500)).length, 500);
      assert.equal(fixture.api.getSpeechText("Hello"), "Hello");
    } finally {
      fixture.cleanup();
    }
  });
});

test("fast voice uses one Gemini multimodal request and stores transcript in chat context", async () => {
  await withTestKey(async () => {
    const calls = [];
    const fixture = makeGeminiFixture(async (...args) => {
      calls.push(args);
      return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify({
        transcript: "How are you?", answer: "I'm well, thanks.",
      }) }] } }] } };
    });
    try {
      const result = await fixture.api.generateVoiceAnswer("voice-chat", Buffer.from("ogg bytes"), "audio/ogg");
      assert.equal(result, "I'm well, thanks.");
      assert.equal(calls.length, 1);
      assert.equal(calls[0][1].contents.at(-1).parts[1].inlineData.mimeType, "audio/ogg");
      assert.equal(calls[0][1].generationConfig.responseMimeType, "application/json");
      const history = fixture.api.readChatHistory();
      assert.deepEqual(history["voice-chat"].map((item) => item.content), ["How are you?", "I'm well, thanks."]);
    } finally { fixture.cleanup(); }
  });
});

test("fast voice rejects unintelligible speech and empty model answers", async () => {
  await withTestKey(async () => {
    let response = { transcript: "NO_SPEECH", answer: "Nothing heard" };
    const fixture = makeGeminiFixture(async () => ({
      data: { candidates: [{ content: { parts: [{ text: JSON.stringify(response) }] } }] },
    }));
    try {
      await assert.rejects(fixture.api.generateVoiceAnswer("c", Buffer.from("a"), "audio/ogg"), /VOICE_NO_SPEECH/);
      response = { transcript: "hello", answer: "" };
      await assert.rejects(fixture.api.generateVoiceAnswer("c", Buffer.from("a"), "audio/ogg"), /VOICE_INVALID_RESPONSE/);
      assert.deepEqual(fixture.api.readChatHistory(), {});
    } finally { fixture.cleanup(); }
  });
});

test("Gemini TTS parses both Interactions audio shapes and rejects bad audio", async () => {
  const wav = makeWav();
  const fixture = makeGeminiFixture(async () => ({ data: {} }));
  try {
    const encoded = wav.toString("base64");
    assert.deepEqual(fixture.api.extractTtsWav({
      steps: [{ type: "model_output", content: [{ type: "audio", data: encoded }] }],
    }), wav);
    assert.deepEqual(fixture.api.extractTtsWav({ output_audio: { data: encoded } }), wav);
    assert.deepEqual(fixture.api.extractTtsWav({ outputAudio: { data: encoded } }), wav);
    assert.throws(() => fixture.api.extractTtsWav({ steps: [] }), /GEMINI_TTS_EMPTY_RESPONSE/);
    assert.throws(() => fixture.api.extractTtsWav({
      output_audio: { data: Buffer.from("not-wave").toString("base64") },
    }), /GEMINI_TTS_INVALID_AUDIO/);
  } finally {
    fixture.cleanup();
  }
});


function ttsHttpError(status, code, message) {
  return Object.assign(new Error("Request failed with status code " + status), {
    response: { status, data: { error: { code, message } } },
  });
}

test("TTS HTTP 400 recovers with a minimal alternate Gemini request and preserves full text and voice", async () => {
  await withTestKey(async () => {
    const wav = makeWav(), calls = [], providers = [];
    const fixture = makeGeminiFixture(async (url, body) => {
      calls.push(body);
      if (calls.length === 1) throw ttsHttpError(400, "invalid_request", "Unknown annotation speech_metadata");
      return { data: { output_audio: { data: wav.toString("base64") } } };
    });
    try {
      const answer = "سلام، آپ کیسے ہیں؟";
      assert.deepEqual(await fixture.api.synthesizeVoiceReply(answer, { onProvider: p => providers.push(p) }), wav);
      assert.equal(calls.length, 2);
      assert.notEqual(calls[0].model, calls[1].model);
      assert.equal(calls[1].input[0].content[0].text, answer);
      assert.equal(calls[1].input[0].content[0].annotations, undefined);
      assert.deepEqual(calls[1].generation_config, calls[0].generation_config);
      assert.deepEqual(providers, ["Gemini " + calls[1].model]);
    } finally { fixture.cleanup(); }
  });
});

test("TTS content_blocked is not retried or sent to another provider", async () => {
  await withTestKey(async () => {
    let calls = 0;
    const fixture = makeGeminiFixture(async () => {
      calls++;
      throw ttsHttpError(400, "content_blocked", "Request refused");
    });
    try {
      await assert.rejects(fixture.api.synthesizeVoiceReply("Hello"), /400/);
      assert.equal(calls, 1);
    } finally { fixture.cleanup(); }
  });
});

test("ambiguous TTS 400 does not retry or cross providers", async () => {
  await withTestKey(async () => {
    const original = process.env.GROQ_API_KEY;
    process.env.GROQ_API_KEY = "test-groq-key";
    let calls = 0;
    const fixture = makeGeminiFixture(async url => {
      assert.match(url, /generativelanguage/);
      calls++;
      throw ttsHttpError(400, undefined, undefined);
    });
    try {
      await assert.rejects(fixture.api.synthesizeVoiceReply("Hello"), /400/);
      assert.equal(calls, 1);
    } finally {
      fixture.cleanup();
      if (original === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = original;
    }
  });
});

test("TTS recognizes JSON-string policy errors and does not retry", async () => {
  await withTestKey(async () => {
    let calls = 0;
    const fixture = makeGeminiFixture(async () => {
      calls++;
      throw Object.assign(new Error("Request failed with status code 400"), {
        response: { status: 400, data: JSON.stringify({ error: { code: "content_blocked" } }) },
      });
    });
    try {
      await assert.rejects(fixture.api.synthesizeVoiceReply("Hello"), /400/);
      assert.equal(calls, 1);
    } finally { fixture.cleanup(); }
  });
});

test("TTS sends a minimal default request, with speech style as an explicit opt-in", async () => {
  await withTestKey(async () => {
    const saved = process.env.GEMINI_TTS_STYLE;
    const calls = [], wav = makeWav();
    const fixture = makeGeminiFixture(async (url, body) => {
      calls.push(body);
      return { data: { output_audio: { data: wav.toString("base64") } } };
    });
    try {
      delete process.env.GEMINI_TTS_STYLE;
      await fixture.api.synthesizeVoiceReply("Assalam o alaikum");
      assert.equal(calls[0].input[0].content[0].annotations, undefined);
      process.env.GEMINI_TTS_STYLE = "Natural";
      await fixture.api.synthesizeVoiceReply("Assalam o alaikum");
      assert.equal(calls[1].input[0].content[0].annotations[0].style, "Natural");
    } finally {
      fixture.cleanup();
      if (saved === undefined) delete process.env.GEMINI_TTS_STYLE;
      else process.env.GEMINI_TTS_STYLE = saved;
    }
  });
});

test("detailed voice answers retain every sentence and are sent to TTS as one complete request", async () => {
  await withTestKey(async () => {
    const answer = Array.from({ length: 20 }, (_, i) => "Explanation point " + (i + 1) + ": a useful example and its reasoning.").join(" ");
    const wav = makeWav(), calls = [];
    const fixture = makeGeminiFixture(async (url, body) => {
      calls.push(body);
      if (url.endsWith("/interactions")) return { data: { output_audio: { data: wav.toString("base64") } } };
      return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify({
        transcript: "Explain this topic in detail", answer,
      }) }] } }] } };
    });
    try {
      const result = await fixture.api.generateVoiceAnswer("detailed", Buffer.from("voice"), "audio/ogg");
      assert.equal(result, answer);
      assert.match(calls[0].systemInstruction.parts[0].text, /complete explanation/);
      assert.doesNotMatch(calls[0].contents.at(-1).parts[0].text, /under 180 characters/);
      assert.equal(calls[0].generationConfig.maxOutputTokens, 4096);
      assert.deepEqual(await fixture.api.synthesizeVoiceReply(result), wav);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].input[0].content[0].text, answer);
    } finally { fixture.cleanup(); }
  });
});

test("Gemini TTS rate limit tries alternate Gemini model before Groq", async () => {
  await withTestKey(async () => {
    const calls = [], wav = makeWav();
    const fixture = makeGeminiFixture(async (url, body) => {
      assert.match(url, /generativelanguage/);
      calls.push(body);
      if (calls.length === 1) throw ttsHttpError(429, "rate_limit_exceeded", "Quota exhausted");
      return { data: { output_audio: { data: wav.toString("base64") } } };
    });
    try {
      assert.deepEqual(await fixture.api.synthesizeVoiceReply("Complete answer"), wav);
      assert.equal(calls.length, 2);
      assert.notEqual(calls[0].model, calls[1].model);
      assert.equal(calls[1].input[0].content[0].text, "Complete answer");
    } finally { fixture.cleanup(); }
  });
});

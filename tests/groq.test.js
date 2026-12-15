"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

function makeBot(post, get) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "kami-groq-fallback-"));
  for (const name of ["kami.js", "groq.js", "custom_prompt.txt"]) {
    fs.copyFileSync(path.join(__dirname, "..", name), path.join(tempDir, name));
  }
  fs.writeFileSync(path.join(tempDir, "chat_history.json"), "{}");
  const requests = [];
  const originalLoad = Module._load;
  Module._load = function (request, ...args) {
    if (request === "axios") return { post: (...params) => {
      requests.push(params);
      return post(...params);
    },
      get: (...params) => {
        requests.push(params);
        if (!get) throw new Error("No Groq model listing was expected");
        return get(...params);
      },
    };
    return originalLoad.call(this, request, ...args);
  };
  let bot;
  try { bot = require(path.join(tempDir, "kami.js")); }
  finally { Module._load = originalLoad; }
  return {
    bot,
    requests,
    tempDir,
    cleanup: () => fs.rmSync(tempDir, { force: true, recursive: true }),
  };
}

async function withKeys(run) {
  const names = ["GEMINI_API_KEY", "GROQ_API_KEY", "GROQ_MODEL", "GEMINI_PRIMARY_TIMEOUT_MS", "GROQ_TTS_MODEL", "GROQ_TTS_VOICE"];
  const previous = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.GROQ_API_KEY = "gsk_test_fallback_secret_1234567890";
  delete process.env.GROQ_MODEL;
  delete process.env.GEMINI_PRIMARY_TIMEOUT_MS;
  delete process.env.GROQ_TTS_MODEL;
  delete process.env.GROQ_TTS_VOICE;
  try { await run(); }
  finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
}

test("Gemini succeeds without contacting Groq and preserves history", async () => {
  await withKeys(async () => {
    const f = makeBot(async url => {
      assert.match(url, /generativelanguage/);
      return { data: { candidates: [{ content: { parts: [{ text: "Gemini answer" }] } }] } };
    });
    try {
      assert.equal(await f.bot.generateTextReply("chat", "Hi"), "Gemini answer");
      assert.equal(f.requests.length, 1);
      assert.deepEqual(f.bot.readChatHistory().chat.map(r => r.content), ["Hi", "Gemini answer"]);
    } finally { f.cleanup(); }
  });
});

for (const status of [401, 429, 503]) {
  test("Gemini HTTP " + status + " falls back to Groq", async () => {
    await withKeys(async () => {
      const f = makeBot(async url => {
        if (url.includes("generativelanguage")) throw Object.assign(new Error("Gemini failure"), { response: { status } });
        return { data: { choices: [{ message: { content: "Groq answer" } }] } };
      });
      try {
        assert.equal(await f.bot.generateGeminiReply("chat", "Hi"), "Groq answer");
        assert.equal(f.requests.length, 2);
        assert.match(f.requests[0][0], /generativelanguage/);
        assert.match(f.requests[1][0], /api.groq.com/);
        const system = f.requests[1][1].messages[0];
        assert.equal(system.role, "system");
        assert.match(system.content, /Default response language: Roman Urdu/);
        assert.match(system.content, /unless the user explicitly requests another language or script/);
      } finally { f.cleanup(); }
    });
  });
}

test("Both providers failing leaves history unchanged", async () => {
  await withKeys(async () => {
    const f = makeBot(async () => { throw new Error("network"); });
    try {
      await assert.rejects(f.bot.generateGeminiReply("chat", "Hi"), e => Boolean(e.geminiFailure));
      assert.deepEqual(f.bot.readChatHistory(), {});
    } finally { f.cleanup(); }
  });
});

test("Groq transcribes and answers when Gemini audio fails", async () => {
  await withKeys(async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ text: "Hello" }) });
    const f = makeBot(async url => {
      if (url.includes("generativelanguage")) throw new Error("Gemini unavailable");
      return { data: { choices: [{ message: { content: "Hi" } }] } };
    });
    try {
      assert.equal(await f.bot.generateVoiceAnswer("chat", Buffer.from("audio"), "audio/ogg"), "Hi");
      assert.equal(f.requests.length, 2);
      const system = f.requests[1][1].messages[0].content;
      assert.match(system, /Default response language: Roman Urdu/);
      assert.match(system, /suitable for spoken audio/);
      assert.doesNotMatch(system, /Reply in the same language as the speaker/);
    } finally { f.cleanup(); globalThis.fetch = original; }
  });
});

test("Gemini audio succeeds without Groq transcription", async () => {
  await withKeys(async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 429 });
    const f = makeBot(async url => {
      assert.match(url, /generativelanguage/);
      return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify({ transcript: "Hello", answer: "Hi" }) }] } }] } };
    });
    try {
      assert.equal(await f.bot.generateVoiceAnswer("chat", Buffer.from("audio"), "audio/ogg"), "Hi");
      assert.equal(f.requests.length, 1);
    } finally { f.cleanup(); globalThis.fetch = original; }
  });
});

test("Groq 404 on default model lists permitted models and switches to a working replacement", async () => {
  await withKeys(async () => {
    const fixture = makeBot(async (url, body) => {
      if (url.includes("generativelanguage")) {
        throw Object.assign(new Error("Gemini unavailable"), { response: { status: 503 } });
      }
      if (body.model === "openai/gpt-oss-120b") {
        throw Object.assign(new Error("Model unavailable"), { response: { status: 404 } });
      }
      assert.equal(body.model, "openai/gpt-oss-20b");
      return { data: { choices: [{ message: { content: "Groq replacement answer" } }] } };
    }, async (url, config) => {
      assert.equal(url, "https://api.groq.com/openai/v1/models");
      assert.equal(config.headers.Authorization, "Bearer " + process.env.GROQ_API_KEY);
      return { data: { data: [
        { id: "whisper-large-v3-turbo" },
        { id: "openai/gpt-oss-120b" },
        { id: "openai/gpt-oss-20b" },
      ] } };
    });
    try {
      assert.equal(await fixture.bot.generateGeminiReply("chat", "Hello"), "Groq replacement answer");
      const firstCalls = fixture.requests.slice();
      assert.equal(firstCalls.filter((x) => x[0].endsWith("/models")).length, 1);
      assert.equal(firstCalls.filter((x) => x[0].endsWith("/chat/completions")).length, 2);
      assert.equal(await fixture.bot.generateGeminiReply("chat", "Next"), "Groq replacement answer");
      // The new default is cached in the module and avoids repeated 404s/list requests.
      assert.equal(fixture.requests.filter((x) => x[0].endsWith("/models")).length, 1);
      assert.equal(fixture.requests.filter((x) => x[0].endsWith("/chat/completions")).length, 3);
    } finally { fixture.cleanup(); }
  });
});

test("explicit GROQ_MODEL is not silently overridden when that model is rejected", async () => {
  await withKeys(async () => {
    process.env.GROQ_MODEL = "invalid-manual-model";
    const fixture = makeBot(async (url) => {
      if (url.includes("generativelanguage")) throw new Error("Gemini failed");
      throw Object.assign(new Error("Unknown model"), { response: { status: 404 } });
    });
    try {
      await assert.rejects(fixture.bot.generateGeminiReply("chat", "Hello"),
        (error) => error.response?.status === 404 && Boolean(error.geminiFailure));
      assert.equal(fixture.requests.length, 2);
    } finally { fixture.cleanup(); }
  });
});



test("image failure uses a vision-capable Groq model with original image bytes", async () => {
  await withKeys(async () => {
    const photo = Buffer.from([255, 216, 255, 217]);
    const f = makeBot(async (url, body) => {
      if (url.includes("generativelanguage")) throw Object.assign(new Error("busy"), { response: { status: 503 } });
      assert.equal(body.model, process.env.GROQ_VISION_MODEL?.trim() || "qwen/qwen3.8-27b");
      assert.equal(body.messages.at(-1).content[1].image_url.url, "data:image/jpeg;base64," + photo.toString("base64"));
      assert.match(body.messages[0].content, /Default response language: Roman Urdu/);
      return { data: { choices: [{ message: { content: "Photo answer" } }] } };
    });
    try {
      assert.equal(await f.bot.generateImageReply("chat", photo, "image/jpeg", "Describe"), "Photo answer");
      assert.equal(f.requests.length, 2);
    } finally { f.cleanup(); }
  });
});

test("Gemini safety block is not bypassed by Groq", async () => {
  await withKeys(async () => {
    const f = makeBot(async url => {
      assert.match(url, /generativelanguage/);
      return { data: { candidates: [{ finishReason: "SAFETY" }] } };
    });
    try {
      await assert.rejects(f.bot.generateTextReply("chat", "Hi"), /SAFETY/);
      await assert.rejects(f.bot.generateVoiceAnswer("chat", Buffer.from("audio"), "audio/ogg"), /blocked/);
      assert.equal(f.requests.length, 2);
    } finally { f.cleanup(); }
  });
});

test("Gemini TTS failure uses Groq female speech; unsupported scripts or excessive replies remain text fallback", async () => {
  await withKeys(async () => {
    const wav = testPcmWav(1);
    const f = makeBot(async (url, body) => {
      if (url.includes("generativelanguage")) throw Object.assign(new Error("busy"), { response: { status: 503 } });
      assert.match(url, /api.groq.com\/openai\/v1\/audio\/speech$/);
      assert.equal(body.voice, process.env.GROQ_TTS_VOICE?.trim() || "autumn");
      assert.equal(body.response_format, "wav");
      return { data: wav };
    });
    try {
      assert.deepEqual(await f.bot.synthesizeVoiceReply("Hello"), wav);
      await assert.rejects(f.bot.synthesizeVoiceReply("नमस्ते"), /GROQ_TTS_UNSUPPORTED_LANGUAGE/);
      await assert.rejects(f.bot.synthesizeVoiceReply("a".repeat(8001)), /GROQ_TTS_UNSUPPORTED_LENGTH/);
      assert.equal(f.requests.filter(x => x[0].includes("api.groq.com")).length, 1);
    } finally { f.cleanup(); }
  });
});

test("Groq voice answer uses a full explanation prompt and a larger token budget without changing text budget", async () => {
  await withKeys(async () => {
    const answer = "Detailed explanation. ".repeat(30).trim();
    const f = makeBot(async () => ({ data: { choices: [{ message: { content: answer } }] } }));
    try {
      const groq = require(path.join(f.tempDir, "groq.js"));
      assert.equal(await groq.generateGroqReply("Explain the subject", [], "", { voiceReply: true }), answer);
      assert.equal(f.requests[0][1].max_completion_tokens, 4096);
      assert.match(f.requests[0][1].messages[0].content, /complete explanation/);
      await groq.generateGroqReply("Hello");
      assert.equal(f.requests[1][1].max_completion_tokens, 700);
    } finally { f.cleanup(); }
  });
});

function testPcmWav(sample, rate = 24000) {
  const wav = Buffer.alloc(46);
  wav.write("RIFF", 0); wav.writeUInt32LE(38, 4);
  wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(2, 40);
  wav.writeInt16LE(sample, 44);
  return wav;
}

test("long Groq backup speech preserves all words and merges ordered PCM into a single WAV", async () => {
  await withKeys(async () => {
    let count = 0;
    const f = makeBot(async (url, body) => {
      if (url.includes("generativelanguage")) throw Object.assign(new Error("quota"), { response: { status: 429 } });
      assert.ok(body.input.length <= 200);
      return { data: testPcmWav(++count) };
    });
    try {
      const answer = Array.from({ length: 85 }, (_, i) => "word" + i).join(" ");
      const result = await f.bot.synthesizeVoiceReply(answer);
      const speechCalls = f.requests.filter(x => x[0].includes("api.groq.com"));
      assert.ok(speechCalls.length > 1);
      assert.equal(speechCalls.map(x => x[1].input).join(" "), answer);
      assert.equal(result.readUInt32LE(4), result.length - 8);
      assert.equal(result.readUInt32LE(40), 2 * count);
      for (let i = 0; i < count; i++) assert.equal(result.readInt16LE(44 + i * 2), i + 1);
    } finally { f.cleanup(); }
  });
});

test("Groq segment failure or format mismatch does not return partial audio", async () => {
  await withKeys(async () => {
    let count = 0;
    const f = makeBot(async () => ({ data: testPcmWav(1, ++count === 1 ? 24000 : 16000) }));
    try {
      const groq = require(path.join(f.tempDir, "groq.js"));
      await assert.rejects(groq.synthesizeGroqSpeech("word ".repeat(60)), /GROQ_TTS_AUDIO_FORMAT_MISMATCH/);
      assert.equal(count, 2);
    } finally { f.cleanup(); }
  });
});

test("binary Groq speech errors expose the provider code and redact credentials", async () => {
  await withKeys(async () => {
    const f = makeBot(async url => {
      if (url.includes("generativelanguage")) throw Object.assign(new Error("quota"), { response: { status: 429 } });
      throw Object.assign(new Error("Request failed with status code 400"), {
        response: { status: 400, data: Buffer.from(JSON.stringify({ error: {
          code: "model_terms_required", message: "Accept model terms. Key " + process.env.GROQ_API_KEY,
        } })) },
      });
    });
    try {
      await assert.rejects(f.bot.synthesizeVoiceReply("Hello"), error => {
        const log = f.bot.describeGeminiError(error);
        assert.match(log, /Groq TTS: HTTP 400/);
        assert.match(log, /model_terms_required/);
        assert.match(log, /Accept model terms/);
        assert.ok(!log.includes(process.env.GROQ_API_KEY));
        return true;
      });
    } finally { f.cleanup(); }
  });
});

test("Groq streaming WAV sizes are repaired before sending or merging", async () => {
  await withKeys(async () => {
    const f = makeBot(async () => {
      const wav = testPcmWav(42);
      wav.writeUInt32LE(0xffffffff, 4);
      wav.writeUInt32LE(0xffffffff, 40);
      return { data: wav };
    });
    try {
      const groq = require(path.join(f.tempDir, "groq.js"));
      const wav = await groq.synthesizeGroqSpeech("Hello");
      assert.deepEqual(wav, testPcmWav(42));
      const long = await groq.synthesizeGroqSpeech("word ".repeat(60));
      assert.equal(long.readUInt32LE(40), 4);
      assert.equal(long.readInt16LE(44), 42);
      assert.equal(long.readInt16LE(46), 42);
    } finally { f.cleanup(); }
  });
});

test("Groq non-WAV response is rejected without interpreting it as raw samples", async () => {
  await withKeys(async () => {
    const f = makeBot(async () => ({ data: Buffer.from("not a WAV") }));
    try {
      const groq = require(path.join(f.tempDir, "groq.js"));
      await assert.rejects(groq.synthesizeGroqSpeech("Hello"), /GROQ_TTS_INVALID_AUDIO.*bytes=9/);
    } finally { f.cleanup(); }
  });
});

test("Groq float WAV is decoded to PCM using installed FFmpeg", {
  skip: require("node:child_process").spawnSync("ffmpeg", ["-version"]).status !== 0,
}, async () => {
  await withKeys(async () => {
    const f = makeBot(async () => {
      const wav = Buffer.alloc(44 + 480 * 4);
      testPcmWav(0).copy(wav, 0, 0, 44);
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.writeUInt16LE(3, 20); wav.writeUInt32LE(96000, 28);
      wav.writeUInt16LE(4, 32); wav.writeUInt16LE(32, 34);
      wav.writeUInt32LE(wav.length - 44, 40);
      for (let i = 44; i < wav.length; i += 4) wav.writeFloatLE(0.25, i);
      return { data: wav };
    });
    try {
      const groq = require(path.join(f.tempDir, "groq.js"));
      const wav = await groq.synthesizeGroqSpeech("Hello");
      assert.equal(wav.readUInt16LE(20), 1);
      assert.equal(wav.readUInt16LE(34), 16);
      assert.equal(wav.readUInt32LE(40), 960);
    } finally { f.cleanup(); }
  });
});

test("Groq automatically routes Arabic script to Saudi Orpheus with Noura and English to Autumn", async () => {
  await withKeys(async () => {
    const f = makeBot(async () => ({ data: testPcmWav(42) }));
    try {
      const groq = require(path.join(f.tempDir, "groq.js"));
      await groq.synthesizeGroqSpeech("السَّلَامُ عَلَيْكُمْ");
      await groq.synthesizeGroqSpeech("Hello");
      assert.equal(f.requests[0][1].model, "canopylabs/orpheus-arabic-saudi");
      assert.equal(f.requests[0][1].voice, "noura");
      assert.equal(f.requests[1][1].model, "canopylabs/orpheus-v1-english");
      assert.equal(f.requests[1][1].voice, "autumn");
      process.env.GROQ_TTS_MODEL = "canopylabs/orpheus-arabic-saudi";
      process.env.GROQ_TTS_VOICE = "aisha";
      await groq.synthesizeGroqSpeech("مرحبا");
      assert.equal(f.requests[2][1].voice, "aisha");
      await assert.rejects(groq.synthesizeGroqSpeech("Hello"), /GROQ_TTS_UNSUPPORTED_LANGUAGE/);
      assert.equal(f.requests.length, 3);
    } finally { f.cleanup(); }
  });
});

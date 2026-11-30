"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { extractIncomingImage } = require("../image");

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kami-image-test-"));
  for (const file of ["kami.js", "groq.js", "custom_prompt.txt"]) {
    fs.copyFileSync(path.join(__dirname, "..", file), path.join(dir, file));
  }
  const calls = [];
  let fail = false;
  const oldLoad = Module._load;
  const previous = {};
  for (const [key, value] of Object.entries({ GEMINI_API_KEY: "test-key", GEMINI_IMAGE_MODEL: "vision-test", GROQ_API_KEY: "test-groq-key" })) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  Module._load = function(name, ...args) {
    if (name === "axios") return { post: async (...args) => {
      calls.push(args);
      if (fail) throw Object.assign(new Error("bad request"), { response: { status: 400 } });
      return { data: { candidates: [{ content: { parts: [{ text: "Image description" }] } }] } };
    }};
    return oldLoad.call(this, name, ...args);
  };
  let bot;
  try { bot = require(path.join(dir, "kami.js")); }
  finally { Module._load = oldLoad; }
  return { bot, calls, dir, fail: () => { fail = true; }, cleanup: () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }};
}

test("detects captionless and ephemeral photos but excludes view-once and quoted media", () => {
  const s = setup();
  try {
    const image = { mimetype: "image/jpeg" };
    assert.equal(extractIncomingImage({ imageMessage: image }), image);
    assert.equal(extractIncomingImage({ ephemeralMessage: { message: { imageMessage: image } } }), image);
    assert.equal(extractIncomingImage({ viewOnceMessageV2: { message: { imageMessage: image } } }), null);
    assert.equal(extractIncomingImage({ imageMessage: { ...image, viewOnce: true } }), null);
    assert.equal(extractIncomingImage({ extendedTextMessage: { contextInfo: { quotedMessage: { imageMessage: image } } } }), null);
  } finally { s.cleanup(); }
});

test("sends caption and image bytes to Gemini; stores text only; supports captionless photos", async () => {
  const s = setup();
  try {
    const photo = Buffer.from([255, 216, 255, 217]);
    assert.equal(await s.bot.generateImageReply("chat", photo, "image/jpeg", "Read this"), "Image description");
    assert.match(s.calls[0][0], /vision-test:generateContent$/);
    assert.deepEqual(s.calls[0][1].contents.at(-1).parts, [
      { text: "Read this" }, { inlineData: { mimeType: "image/jpeg", data: photo.toString("base64") } },
    ]);
    await s.bot.generateImageReply("chat", photo, "image/jpeg", "");
    assert.match(s.calls[1][1].contents.at(-1).parts[0].text, /visible text/);
    assert.equal(s.calls[1][1].contents[0].parts.length, 1);
    const history = fs.readFileSync(path.join(s.dir, "chat_history.json"), "utf8");
    assert.ok(!history.includes(photo.toString("base64")));
    assert.match(history, /Image description/);
  } finally { s.cleanup(); }
});

test("rejects invalid and oversized images and never falls back to text-only Groq", async () => {
  const s = setup();
  try {
    assert.throws(() => s.bot.validateImageMetadata({ fileLength: s.bot.MAX_IMAGE_BYTES + 1 }), /IMAGE_TOO_LARGE/);
    assert.throws(() => s.bot.validateImageMetadata({ mimetype: "image/gif" }), /IMAGE_UNSUPPORTED_FORMAT/);
    await assert.rejects(s.bot.generateImageReply("chat", Buffer.alloc(0), "image/jpeg"), /IMAGE_EMPTY/);
    await assert.rejects(s.bot.generateImageReply("chat", Buffer.alloc(s.bot.MAX_IMAGE_BYTES + 1), "image/jpeg"), /IMAGE_TOO_LARGE/);
    await assert.rejects(s.bot.generateImageReply("chat", Buffer.from("not a photo"), "image/jpeg"), /IMAGE_INVALID/);
    assert.equal(s.calls.length, 0);
    s.fail();
    await assert.rejects(s.bot.generateImageReply("chat", Buffer.from([255, 216, 255]), "image/jpeg"), /bad request/);
    assert.equal(s.calls.length, 1);
  } finally { s.cleanup(); }
});

"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const { spawnSync } = require("node:child_process");
const { synthesizeLocalSpeech, synthesizePiperSpeech, synthesizeIndicSpeech, selectIndicLanguage, selectPiperModel, selectVoice, normalizeWav } = require("../local-tts");
const { wavToWhatsAppVoiceNote } = require("../voice");

function wavFixture() {
  const wav = Buffer.alloc(48);
  wav.write("RIFF", 0); wav.writeUInt32LE(0x7ffff024, 4);
  wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(22050, 24); wav.writeUInt32LE(44100, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(0x7ffff000, 40);
  return wav;
}

test("local voice selection and WAV stream size repair", () => {
  assert.equal(selectVoice("السلام علیکم", "auto"), "ur+f3");
  assert.equal(selectVoice("Hello", "auto"), "en+f3");
  assert.equal(selectVoice("Hello", "en-gb+f2"), "en-gb+f2");
  assert.throws(() => selectVoice("Hello", "-m; bad"), /LOCAL_TTS_INVALID_VOICE/);
  const wav = normalizeWav(wavFixture());
  assert.equal(wav.readUInt32LE(4), 40);
  assert.equal(wav.readUInt32LE(40), 4);
});

test("local synthesis preserves complete text over stdin without shell or network", async () => {
  const text = "Detailed explanation with examples. ".repeat(80).trim();
  let received = "";
  const result = await synthesizeLocalSpeech(text, {
    spawnImpl(command, args, opts) {
      assert.equal(opts.shell, false);
      assert.ok(args.includes("--stdin"));
      assert.ok(!args.includes(text));
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => {};
      child.stdin = new Writable({
        write(chunk, enc, cb) { received += chunk.toString(); cb(); },
        final(cb) {
          cb();
          queueMicrotask(() => { child.stdout.end(wavFixture()); child.emit("close", 0); });
        },
      });
      return child;
    }
  });
  assert.equal(received, text);
  assert.equal(result.readUInt32LE(40), 4);
});

test("installed eSpeak NG produces a real WhatsApp OGG note", {
  skip: spawnSync("espeak-ng", ["--version"]).status !== 0 || spawnSync("ffmpeg", ["-version"]).status !== 0,
}, async () => {
  const wav = await synthesizeLocalSpeech("This is a complete local speech test.");
  const ogg = await wavToWhatsAppVoiceNote(wav);
  assert.equal(ogg.toString("ascii", 0, 4), "OggS");
});

test("Piper selects installed Urdu and English neural models", () => {
  assert.match(selectPiperModel("السلام علیکم", {}), /ur_PK-aegis_female-medium\.onnx$/);
  assert.match(selectPiperModel("Hello", {}), /en_US-lessac-medium\.onnx$/);
  assert.match(selectPiperModel("Roman Urdu", { PIPER_TTS_LANGUAGE: "ur" }), /ur_PK-aegis_female-medium\.onnx$/);
  assert.throws(() => selectPiperModel("Hello", { PIPER_TTS_LANGUAGE: "bad" }), /PIPER_TTS_INVALID_LANGUAGE/);
});

test("Piper passes the full explanation through stdin and returns one WAV", async () => {
  const answer = "Complete detailed answer. ".repeat(100).trim();
  let received = "";
  const wav = await synthesizePiperSpeech(answer, {
    exists: () => true,
    spawnImpl(command, args, opts) {
      assert.equal(opts.shell, false);
      assert.match(args[0], /piper-voice\.py$/);
      assert.ok(!args.includes(answer));
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => {};
      child.stdin = new Writable({
        write(chunk, enc, cb) { received += chunk.toString(); cb(); },
        final(cb) {
          cb();
          queueMicrotask(() => { child.stdout.end(wavFixture()); child.emit("close", 0); });
        },
      });
      return child;
    },
  });
  assert.equal(received, answer);
  assert.equal(wav.readUInt32LE(40), 4);
  await assert.rejects(synthesizePiperSpeech(answer, { exists: () => false }), /PIPER_TTS_MODEL_MISSING/);
});


test("Hindi is not silently routed through the English Piper voice", () => {
  assert.throws(() => selectPiperModel("आप कैसे हैं?", {}), /PIPER_TTS_UNSUPPORTED_LANGUAGE/);
  assert.equal(selectIndicLanguage("آپ کیسے ہیں؟"), "ur");
  assert.equal(selectIndicLanguage("आप कैसे हैं?"), "hi");
  assert.equal(selectIndicLanguage("How are you?"), "en");
});

test("Indic sends the full text to local neural synthesis as one WAV", async () => {
  const answer = "یہ ایک مکمل تفصیلی جواب ہے۔ ".repeat(50).trim();
  let received = "";
  const wav = await synthesizeIndicSpeech(answer, {
    exists: () => true,
    spawnImpl(command, args, opts) {
      assert.equal(opts.shell, false);
      assert.match(args[0], /indic-voice\.py$/);
      assert.equal(args[1], "ur");
      assert.ok(!args.includes(answer));
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => {};
      child.stdin = new Writable({
        write(chunk, enc, cb) { received += chunk.toString(); cb(); },
        final(cb) {
          cb();
          queueMicrotask(() => { child.stdout.end(wavFixture()); child.emit("close", 0); });
        },
      });
      return child;
    },
  });
  assert.equal(received, answer);
  assert.equal(wav.readUInt32LE(40), 4);
  await assert.rejects(synthesizeIndicSpeech(answer, { exists: () => false }), /INDIC_TTS_NOT_INSTALLED/);
});

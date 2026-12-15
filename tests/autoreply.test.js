"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const Module = require("node:module");

function makeFixture() {
  const ev = new EventEmitter();
  const sent = [], requests = [];
  const socket = { ev, sendMessage: async (jid, payload, options) => sent.push({ jid, payload, options }) };
  const stubAI = {
    extractIncomingText: (message) => (message.conversation || message.extendedTextMessage?.text || "").trim(),
    generateTextReply: async (jid, text) => { requests.push([jid, text]); return "Groq: " + text; },
    splitReply: (text) => [text],
    getSafeErrorReply: () => "Error",
    describeGeminiError: () => "safe error",
  };
  const realLoad = Module._load;
  Module._load = function (name, ...args) {
    if (name === "@adiwajshing/baileys") return {
      default: () => socket,
      useMultiFileAuthState: async () => ({ state: {}, saveCreds: () => {} }),
      fetchLatestBaileysVersion: async () => ({ version: [1, 2, 3] }),
      DisconnectReason: { loggedOut: 401, badSession: 500, connectionReplaced: 440 },
    };
    if (name === "pino") return () => ({ level: "silent" });
    if (name === "qrcode-terminal") return { generate: () => {} };
    if (name === "./kami") return stubAI;
    return realLoad.call(this, name, ...args);
  };
  let bot;
  try {
    const id = path.join(__dirname, "..", "index.js");
    delete require.cache[require.resolve(id)];
    bot = require(id);
  } finally { Module._load = realLoad; }
  return { bot, ev, sent, requests };
}

function msg(jid, id, text, fromMe = false) {
  return { key: { remoteJid: jid, id, fromMe }, message: { conversation: text } };
}

test("all new text messages in a batch use Groq; ignore own/old/duplicate events", async () => {
  const { bot, ev, sent, requests } = makeFixture();
  await bot.startKamiBot();
  const group = "123@g.us", privateChat = "456@s.whatsapp.net";
  const a = msg(group, "1", "Hello everyone"), b = msg(group, "2", "!owner"), c = msg(privateChat, "3", "/hello");
  ev.emit("messages.upsert", { type: "notify", messages: [a, b, c, msg(group, "4", "from bot", true), msg(group, "5", "   ")] });
  ev.emit("messages.upsert", { type: "notify", messages: [a] });
  ev.emit("messages.upsert", { type: "append", messages: [msg(group, "6", "old chat sync")] });
  ev.emit("messages.upsert", { type: "notify", messages: [msg("status@broadcast", "7", "status text")] });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [[group, "Hello everyone"], [privateChat, "/hello"], [group, "!owner"]]);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.filter(x => x.jid === group).map(x => x.payload.text), ["Groq: Hello everyone", "Groq: !owner"]);
  assert.deepEqual(sent.filter(x => x.jid === privateChat).map(x => x.payload.text), ["Groq: /hello"]);
  assert.ok(sent.every(x => x.options.quoted));
});

test("recover recent append messages for unsaved phone and LID chats without replying to history", async () => {
  const { bot, ev, sent, requests } = makeFixture();
  await bot.startKamiBot();
  const now = Math.floor(Date.now() / 1000);
  const phone = "555@s.whatsapp.net", lid = "987654@lid";
  const fresh = { ...msg(phone, "new-1", "First contact"), messageTimestamp: now };
  const freshLid = { ...msg(lid, "new-2", "New LID contact"), messageTimestamp: { toString: () => String(now) } };
  const old = { ...msg(phone, "old", "Old history"), messageTimestamp: now - 3600 };
  const future = { ...msg(phone, "future", "Future message"), messageTimestamp: now + 3600 };
  const own = { ...msg(phone, "own", "Own message", true), messageTimestamp: now };
  const status = { ...msg("status@broadcast", "status", "Status"), messageTimestamp: now };
  const noContent = { key: { remoteJid: lid, id: "stub", fromMe: false }, messageTimestamp: now };
  ev.emit("messages.upsert", { type: "append", messages: [
    old, future, own, status, noContent, msg(phone, "unknown", "Missing timestamp"), fresh, freshLid,
  ] });
  ev.emit("messages.upsert", { type: "notify", messages: [fresh, freshLid, msg("123456@lid", "notify-lid", "Live LID")] });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [[phone, "First contact"], [lid, "New LID contact"], ["123456@lid", "Live LID"]]);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.map(x => x.jid), [phone, lid, "123456@lid"]);
});

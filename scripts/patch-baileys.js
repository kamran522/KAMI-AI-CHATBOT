"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Upstream issue #2810: the string "0" is truthy but means online.
function patchSource(source) {
  const old = ["!!node.attrs.offline", "node.attrs.offline ? 'append' : 'notify'"];
  const fixed = [
    "(!!node.attrs.offline && node.attrs.offline !== '0')",
    "(node.attrs.offline && node.attrs.offline !== '0') ? 'append' : 'notify'",
  ];
  for (let i = 0; i < old.length; i++) {
    if (source.includes(fixed[i])) continue;
    const count = source.split(old[i]).length - 1;
    if (count !== 1) throw new Error("Unexpected Baileys source layout for patch " + (i + 1));
    source = source.replace(old[i], fixed[i]);
  }
  return source;
}

function main() {
  const root = path.join(__dirname, "..", "node_modules", "@adiwajshing", "baileys");
  const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  if (version !== "6.7.24") {
    console.info("Skipping legacy WhatsApp patch for Baileys " + version);
    return;
  }
  const file = path.join(root, "lib", "Socket", "messages-recv.js");
  const original = fs.readFileSync(file, "utf8");
  const patched = patchSource(original);
  if (patched === original) {
    console.info("WhatsApp receive patch already applied.");
    return;
  }
  // Check syntax before writing, then atomically replace the dependency file.
  new vm.Script(patched, { filename: file });
  const temp = file + ".kami-" + process.pid;
  try {
    fs.writeFileSync(temp, patched, { mode: fs.statSync(file).mode, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  console.info("Applied WhatsApp offline=0 receive patch.");
}

if (require.main === module) {
  try { main(); } catch (error) {
    console.error("WhatsApp receive patch failed: " + error.message);
    process.exitCode = 1;
  }
}
module.exports = { patchSource };

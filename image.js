"use strict";

// Respect view-once privacy; do not unwrap view-once messages or quoted media.
function extractIncomingImage(message) {
  let content = message;
  for (let depth = 0; depth < 6 && content?.ephemeralMessage?.message; depth++) {
    content = content.ephemeralMessage.message;
  }
  if (content?.viewOnceMessage || content?.viewOnceMessageV2 || content?.viewOnceMessageV2Extension) return null;
  const image = content?.imageMessage;
  return image && !image.viewOnce ? image : null;
}

module.exports = { extractIncomingImage };

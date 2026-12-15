# KAMI AI CHAT BOT

A WhatsApp auto-reply bot powered by Google Gemini, with Groq AI as an optional failover provider for text, voice and images, using Baileys. Incoming text messages receive text answers and incoming WhatsApp voice notes receive spoken answers automatically—no `!ai`, `/ai`, or other command is required.

**Creator:** Kamran Hasil  
**WhatsApp:** +92 339 5267262  
**Email:** kamranhasilbaloch@gmail.com

## Features

- Automatic replies to incoming WhatsApp text in private chats and groups
- Faster WhatsApp voice-note replies: one Gemini audio request understands the note and drafts its response; a second request generates the voice (OGG/Opus)
- Keeps conversation context between voice notes and text; voice-note replies stay audio-only and do not send transcript or subtitle messages
- Google Gemini integration with optional Groq failover for text replies and voice-note understanding
- Groq Whisper fallback transcription when Gemini cannot understand a voice note, plus Qwen vision and Orpheus female speech fallback
- Google Gemini integration and a custom bot personality/prompt
- Recent conversation context per chat
- WhatsApp QR-code pairing
- Gemini connection diagnostics via `npm run check:gemini`
- Automatic retry notifications: the bot says “🔄 Updating, please wait...” when Gemini has a temporary outage
- Clearer final error messages and server-side diagnostic details

> **Note:** The prompt contains examples of searches, appointments, and reminders. Those actions are not standalone integrations in this repository. Text replies require a working Gemini or Groq API key; synthesized voice replies also require Gemini TTS, an internet connection, and a connected WhatsApp session.

## Requirements

- Linux server (the commands below use Ubuntu/Debian conventions)
- Node.js **18 or newer** and npm
- Git
- Google Gemini API key or a Groq key for text and voice understanding (Gemini still required for voice synthesis)
- A WhatsApp account to link as a device
- **FFmpeg with libopus support** for outgoing WhatsApp voice-note encoding (`sudo apt-get install -y ffmpeg`)

## Installation

Connect to your server over SSH and run:

```bash
git clone https://github.com/kamran522/KAMI-AI-CHATBOT.git
cd KAMI-AI-CHATBOT
node --version
npm --version
npm install
```

Create `key.json` in the project directory with your own Gemini API key. Do **not** commit or share it:

```json
{
  "geminiApiKey": "YOUR_GEMINI_API_KEY"
}
```

Protect the key file:

```bash
chmod 600 key.json
```

The default model is `gemini-3.5-flash-lite`. Test Gemini access before launching WhatsApp:

```bash
npm run check:gemini
```

If needed, select a different model for a single command:

```bash
GEMINI_MODEL=gemini-3.5-flash-lite npm run check:gemini
```

## Gemini primary provider and Groq fallback

The bot attempts **Gemini first** for all supported inputs. If it fails (including timeout, quota, invalid/missing Gemini key, or unavailable model), the bot automatically asks the appropriate **Groq backup model** using its separate private API key, preserving the same custom prompt and chat history. Gemini safety blocks are not automatically bypassed.

To configure Groq, add `groqApiKey` to your **private**, gitignored `key.json` on the server. Keep the Gemini key if you have one:

```json
{
  "geminiApiKey": "YOUR_REAL_GEMINI_KEY",
  "groqApiKey": "YOUR_REAL_GROQ_KEY"
}
```

Never put API keys into GitHub, WhatsApp, or public logs. Both `GEMINI_API_KEY` and `GROQ_API_KEY` environment variables are supported and override the corresponding `key.json` fields.

Groq chat uses `openai/gpt-oss-120b` by default, replacing the `llama-3.3-70b-versatile` model deprecated for Free and Developer accounts on August 16, 2026. If the default receives HTTP 404, the bot fetches `GET /openai/v1/models` and tries a listed replacement from `openai/gpt-oss-20b` or `qwen/qwen3.8-27b` (where available), caching the working choice. An explicit `GROQ_MODEL` setting is always respected and is not automatically replaced. Groq speech-to-text uses `whisper-large-v3-turbo`. Supported environment overrides: `GROQ_MODEL`, `GROQ_TRANSCRIPTION_MODEL`, `GROQ_TIMEOUT_MS` (default 18000), `GEMINI_PRIMARY_TIMEOUT_MS` (default 12000 with Groq enabled), and `GEMINI_VOICE_TIMEOUT_MS` (default 45000 with Groq enabled). The models need to be available to your account.

Test Groq with a live text request:

```bash
cd ~/KAMI-AI-CHATBOT
npm run check:groq
```

To test a specific current model without permanently changing the configuration:

```bash
GROQ_MODEL=openai/gpt-oss-120b npm run check:groq
```

Check the models exposed to your account in [Groq's model API documentation](https://console.groq.com/docs/models). A 404 for a configured model can mean that the model was retired or your Groq account cannot access it. Model permissions and pricing may differ by plan.

**WhatsApp text:** When Groq is configured, the bot tries Gemini once and switches to Groq upon failure, without spending time on extra Gemini retries. Without Groq, the previous Gemini retry behavior is unchanged.

**WhatsApp voice notes:** Gemini understands and answers voice notes first. If it fails, Groq Whisper transcribes the note and Groq chat generates the answer. Gemini Kore is used for speech synthesis first. If it fails, Groq Orpheus tries the female Autumn voice for Latin-script replies. Orpheus English is not a general multilingual model. Longer replies are synthesized in segments of up to 200 characters per request, joined into a single WAV and sent as one WhatsApp voice note. Unsupported or failed audio is delivered as complete text.

Text, voice notes and images go to Gemini first and may be shared with Groq when Gemini fails. Safety blocks and invalid input do not trigger failover. The bot does not save original audio files, but chat transcripts continue to be stored in `chat_history.json`. Different providers may charge separately and have different privacy policies.

If both providers fail, the bot sends an error message rather than silently dropping the reply. The update script checks Gemini and, if it fails, validates Groq before restarting PM2. API keys stay on your server and are never uploaded by the updater.

## Voice-note replies

Voice notes sent to the bot (WhatsApp push-to-talk audio, including disappearing voice notes) are processed automatically in private chats and groups. Audio files sent as attachments are not processed as voice notes.

1. The bot downloads an incoming voice note in memory. **One Gemini request** transcribes it and drafts the answer. If this fails, Groq Whisper and Groq chat can provide the transcript and answer.
2. The transcript and answer enter the existing conversation context.
3. Gemini Text-to-Speech speaks the complete generated answer. FFmpeg converts its WAV output to OGG/Opus, and Baileys sends it with `ptt: true` so WhatsApp displays a voice message.
4. Successful spoken replies are audio-only. If speech synthesis, FFmpeg conversion or audio delivery fails, the bot sends the full generated answer as text. If transcription fails, it sends a short error message. Large notes (over **8 MB** or **3 minutes**) are rejected.

Install FFmpeg on the Linux server before starting the bot:

```bash
sudo apt-get update
sudo apt-get install -y ffmpeg
ffmpeg -encoders | grep libopus
```

Check speech generation and conversion before testing WhatsApp:

```bash
npm run check:voice
```

This performs one real Gemini TTS request using your API key and validates FFmpeg OGG/Opus conversion. It prints whether the error is from the speech API, a timeout, or encoding. It does not send a WhatsApp message, save the audio, or print your API key. A working `npm run check:gemini` only proves text generation works, **not voice synthesis**.

The existing `GEMINI_API_KEY` or `key.json` is reused. Optional environment variables:

| Variable | Default | Use |
| --- | --- | --- |
| `GEMINI_AUDIO_MODEL` | `GEMINI_MODEL` / `gemini-3.5-flash-lite` | Audio transcription |
| `GEMINI_TTS_MODEL` | `gemini-3.8-flash-tts` | Speech synthesis via Gemini Interactions API |
| `GEMINI_TTS_VOICE` | `Kore` | Synthetic voice |

Voice replies explain every part of substantive questions, including reasoning and examples when useful, rather than targeting one or two sentences. Simple greetings remain brief. Both Gemini and Groq voice-answer generation use a 4096-token budget. The entire generated answer is passed to TTS and sent as one WhatsApp voice note when synthesis succeeds; the incoming note limit remains 8 MB and 3 minutes. Outgoing WAV input is bounded to 16 MB and encoded OGG output to 8 MB. Long replies may take longer or fall back to complete text if provider or size limits are reached. The bot also sends only the most recent four conversation turns to Gemini for voice notes and reuses the HTTPS connection between its AI and speech requests. Actual response time still depends on Gemini and WhatsApp. For diagnosis, check the `Voice-note timings (ms)` line in `pm2 logs kami-ai-chat-bot`.

Voice synthesis defaults to a 60-second deadline per Gemini request. Adjust with `VOICE_TTS_TIMEOUT_MS` (milliseconds, allowed range 3000–120000). Voice answer generation allows more time: `GEMINI_VOICE_TIMEOUT_MS` defaults to 45000 with Groq enabled; `GROQ_VOICE_TIMEOUT_MS` defaults to 45000 unless `GROQ_TIMEOUT_MS` is set. This is an upper bound on the **TTS request**, not a total response-time guarantee.

The selected models must be available to your Gemini API key. The audio-to-answer request and the text-to-speech request each consume Gemini API quota or paid credits. The existing `npm run check:gemini` command tests text generation only; it does not verify TTS model access.

**Privacy:** Incoming voice-note bytes are sent to Google's Gemini API for transcription and processed in memory rather than stored locally. The resulting transcript is saved in the same `chat_history.json` file used for text conversations. Use this bot only where participants understand voice notes will be processed by Gemini.

**Troubleshooting failed voice replies:** The bot prints `Voice reply failed at Gemini TTS`, `Voice reply failed at FFmpeg OGG/Opus encoding`, or `Voice reply failed at WhatsApp audio delivery` with safe diagnostic details and processing times. An HTTP 404 usually means the TTS model is unavailable to the API key, HTTP 429 can mean quota/rate limiting, and a timeout suggests the TTS service is too slow for the configured deadline. Change `VOICE_TTS_TIMEOUT_MS` only after checking the real error.

**Limitations:** Voice notes are limited to 8 MB and 3 minutes. The bot attempts to speak the complete answer and falls back to text when audio is unavailable. Actual voice synthesis depends on the external Gemini TTS model; it cannot be guaranteed offline.

## Start the bot manually

```bash
npm start
```

If your WhatsApp account is not already linked, scan the terminal QR code using **WhatsApp → Linked devices → Link a device**.

Manual startup keeps the bot running only while the Node.js process is running. Use PM2 below for a long-running server deployment. Stop a manual instance with `Ctrl+C` **before** starting it through PM2 so two processes do not use the same WhatsApp session.

## Run the bot 24/7 with PM2 (recommended)

PM2 keeps the Node.js process running after you disconnect from SSH, automatically restarts it after a crash, and can restore it when the server reboots.

### 1. Install PM2

```bash
sudo npm install -g pm2
```

### 2. Start KAMI AI CHAT BOT

From your cloned repository directory:

```bash
cd ~/KAMI-AI-CHATBOT
pm2 start index.js --name kami-ai-chat-bot --time
```

The project uses `gemini-3.5-flash-lite` by default. To set it explicitly on first start, use:

```bash
GEMINI_MODEL=gemini-3.5-flash-lite pm2 start index.js --name kami-ai-chat-bot --time
```

Use **only one** of the two start commands above, not both.

### 3. Enable startup after reboot

```bash
pm2 startup
```

**Important:** PM2 prints a command beginning with `sudo env ...`. Copy and run that **exact command** on your server to register the startup service for your current Linux user.

Then save the running process list:

```bash
pm2 save
```

### 4. Check whether the bot is running

```bash
pm2 status
pm2 logs kami-ai-chat-bot --lines 100
```

Press `Ctrl+C` to stop *viewing the logs*; the PM2-managed bot keeps running.

### PM2 management commands

| Task | Command |
| --- | --- |
| Show running processes | `pm2 status` |
| Show live logs | `pm2 logs kami-ai-chat-bot` |
| Show last 100 log lines | `pm2 logs kami-ai-chat-bot --lines 100` |
| Restart the bot | `pm2 restart kami-ai-chat-bot` |
| Restart after changing environment variables | `pm2 restart kami-ai-chat-bot --update-env` |
| Stop the bot | `pm2 stop kami-ai-chat-bot` |
| Start a stopped bot | `pm2 start kami-ai-chat-bot` |
| Remove the bot from PM2 | `pm2 delete kami-ai-chat-bot` |
| Monitor CPU/memory | `pm2 monit` |
| Save process list after changes | `pm2 save` |

### Update the bot on the server

**Recommended:** Run the prompt-safe updater instead of a direct `git pull`:

```bash
bash ~/KAMI-AI-CHATBOT/scripts/update-bot.sh
```

This backs up your local `custom_prompt.txt` under `~/.kami-ai-backups/`, temporarily restores its committed version for `git pull --ff-only`, then restores your own prompt. It runs tests and checks Gemini connectivity before restarting PM2. It will not overwrite other modified tracked files. The GitHub repository also merges the owner's own pull requests after CI tests pass; external contributors' PRs still require review.

**One-time setup for existing installations with a blocked `git pull`:** First make the updater available while preserving your current prompt:

```bash
cd ~/KAMI-AI-CHATBOT
cp -p custom_prompt.txt ~/custom_prompt_backup.txt
git restore --worktree -- custom_prompt.txt
git pull --ff-only origin main
cp -p ~/custom_prompt_backup.txt custom_prompt.txt
bash scripts/update-bot.sh
```

The backup remains in your home directory. Do not use `git reset --hard` to fix a local prompt conflict.

```bash
cd ~/KAMI-AI-CHATBOT
git pull
npm install
npm run check:gemini
pm2 restart kami-ai-chat-bot --update-env
pm2 save
```

Do not delete `key.json` or `kami-ai-session/` while updating: they hold your credentials and WhatsApp login state. If you previously installed the bot in another directory (for example `~/new/kami-ai-chat-bot`), substitute your actual path in these examples.

### Troubleshooting

- **No WhatsApp QR:** The bot may already have a valid paired session. Check `pm2 logs kami-ai-chat-bot` first.
- **Gemini HTTP 503:** The selected model is temporarily overloaded. Retry later or test another available model with `GEMINI_MODEL=MODEL_NAME npm run check:gemini`.
- **Gemini HTTP 401/403:** Check your API key and project access.
- **Gemini HTTP 429:** Your requests are being rate-limited or quota-limited.
- **Repeated WhatsApp decryption errors:** Make sure only one bot process uses the same WhatsApp session. Avoid resetting a working session unless necessary.
- **Bot offline after reboot:** Run `pm2 startup`, execute the printed `sudo` command, then `pm2 save`. Check `pm2 status` after reboot.

**24/7 limitation:** PM2 cannot keep the bot online if the server is powered off, networking is down, the WhatsApp link is disconnected, or Gemini is unavailable. It manages the local bot process; it does not guarantee external service uptime.

## Security

- Never upload `key.json`, `kami-ai-session/`, or private chat history to GitHub.
- `.gitignore` excludes these sensitive files.
- Protect SSH access and keep server dependencies updated.



## WhatsApp image reading

Send a normal photo (JPEG, PNG or WebP, up to 8 MB) with or without a caption. Without a caption, the bot describes the image and reads visible text in its original language. With a caption, it answers your question about the image.

Uses the existing Gemini API key and model. Optionally set `GEMINI_IMAGE_MODEL` to a vision-capable Gemini model; it defaults to `GEMINI_MODEL` or the bot's existing default. Image bytes are sent to Gemini for analysis, kept in memory by the bot, and not written to chat history; captions and generated answers are saved as text. View-once image bytes are not analyzed. When Gemini fails to respond, Groq uses its vision-capable Qwen model with the actual image bytes, not a text-only caption guess. Image documents, stickers and quoted photos are not supported by this feature.

Examples: send a screenshot with "Read this", or a photo with "Translate the visible text into English".

### WhatsApp receive recovery (Baileys 6.7.24)

The bot accepts normal `notify` messages from both phone-number and LID addresses without a saved-contact requirement. It also accepts timestamped `append` messages from the current socket lifetime that are at most five minutes old (with up to 30 seconds of future clock skew). Older or undated history, status/broadcast/newsletter messages, own messages and duplicate events are ignored by the corresponding receive filters. Messages received before the socket starts are not intentionally replayed.

For missing replies, enable privacy-conscious receive diagnostics with `WA_RECEIVE_DEBUG=true npm start` (on POSIX shells). This logs event type, JID suffix and content type, not message bodies or complete JIDs. Missing decoded payload warnings can indicate decryption or synchronization problems, but do not identify the precise cause. To inspect raw Baileys logs, optionally set `WA_LOG_LEVEL=warn` or `WA_LOG_LEVEL=debug` locally; those dependency logs may contain private identifiers, so do not share them without redaction. Disable diagnostics after troubleshooting. The application does not force-flush synchronization, change encryption checks, or rewrite LID addresses.

`npm install` applies a narrow, version-checked workaround for the legacy Baileys `offline="0"` misclassification ([upstream report](https://github.com/WhiskeySockets/Baileys/issues/2810)). To reapply after an installation with scripts disabled, run `npm run fix:whatsapp`. The patch preserves actual offline/history messages as `append` and does not disable encryption checks or clear credentials. Recent sent messages are cached in memory for retries; they are not retained across process restarts. If initial synchronization is still stuck, check the linked device and re-pair only if needed. The patch does not repair corrupted Signal sessions. For diagnosis only, set `WA_FIRE_INIT_QUERIES=false` to bypass initialization queries, and restore the default after testing. Existing `GEMINI_TTS_VOICE` environment overrides take precedence over the restored Kore default.

### Groq media backup settings

- `GROQ_VISION_MODEL` defaults to `qwen/qwen3.8-27b`.
- `GROQ_TTS_MODEL` defaults to `canopylabs/orpheus-v1-english`, `GROQ_TTS_VOICE` defaults to `autumn` (female). If explicitly selecting the Saudi Arabic model, the default voice is `noura`. Groq speech is limited to 200 characters per request and supported languages; long replies use up to 40 sequential segments within a 120-second synthesis budget, joined into one PCM WAV (16 MB maximum). All segments must succeed or the complete answer is sent as text;  the Latin-script check is not a language detector and Roman Urdu/Balochi pronunciation is not guaranteed. Unsupported or failed speech returns the complete answer as text, without truncation. Gemini Kore remains the primary voice.
- Gemini is attempted first for every request; the existing timeout overrides bound the primary attempt when Groq is configured. Both services require valid keys and model access.

### Voice synthesis recovery

Gemini TTS uses a minimal single-speaker request by default (set `GEMINI_TTS_STYLE` to opt into delivery-style annotations). For a recognized HTTP 400 request configuration error, HTTP 404 or HTTP 429, the bot attempts one minimal request with an alternate Gemini 3.8 TTS model, preserving the original answer and configured voice. Explicit content blocks and unclassified HTTP 400 errors are not retried or sent to another provider; the existing text fallback is used. Recognized configuration errors may use the existing Groq backup when available. Live voice timing logs identify the successful speech provider. Set `GEMINI_TTS_BACKUP_MODEL` to override the alternate model. The original AI answer is not regenerated. `npm run check:voice` now identifies the speech provider; use `npm run check:voice -- "Assalam o alaikum, aap kaise hain?"` to test representative non-private text. Recovery may add latency and API usage.


### Offline speech synthesis on Linux (Kali or Ubuntu)

Install the native CPU speech engine and encoder:

```bash
sudo apt update
sudo apt install -y espeak-ng ffmpeg
espeak-ng --voices
VOICE_TTS_PROVIDER=local npm run check:voice -- "Hello. This voice is generated locally."
VOICE_TTS_PROVIDER=local npm run check:voice -- "السلام علیکم۔ یہ آواز مقامی طور پر تیار کی گئی ہے۔"
```

Enable local TTS in PM2:

```bash
VOICE_TTS_PROVIDER=local LOCAL_TTS_VOICE=auto pm2 restart kami-ai-chat-bot --update-env
pm2 save
```

Local mode sends no speech synthesis requests to Gemini or Groq. Gemini or Groq still understands the incoming voice note and generates the detailed answer, so an AI API key and internet are still required for the overall bot. The complete answer is streamed to eSpeak NG over stdin, and its WAV output is converted to one WhatsApp OGG/Opus voice note in memory. There is no 200-character API restriction. Existing 16 MB WAV and 8 MB OGG safety bounds still apply; a failed local synthesis returns complete text rather than partial audio.

| Variable | Default | Meaning |
| --- | --- | --- |
| VOICE_TTS_PROVIDER | cloud | Set to local to use only eSpeak NG; cloud restores existing Gemini/Groq speech |
| LOCAL_TTS_VOICE | auto | Urdu-script text uses ur+f3, Devanagari uses hi+f3, other text uses en+f3; set a supported eSpeak voice explicitly for other languages |
| LOCAL_TTS_SPEED | 155 | Words per minute (100–250) |
| LOCAL_TTS_TIMEOUT_MS | 60000 | Local synthesis deadline (3000–120000 ms) |
| LOCAL_TTS_BIN | espeak-ng | Trusted local executable |

Urdu voice answers are requested in Urdu script in local mode; normal text replies retain their existing language settings. Automatic script selection cannot distinguish every language. The f3 variant sounds feminine but robotic, not like Gemini Kore. Balochi pronunciation is not guaranteed. Local TTS uses no GPU, API key or speech quota.

To restore cloud speech, run `VOICE_TTS_PROVIDER=cloud pm2 restart kami-ai-chat-bot --update-env` and `pm2 save`.


### Natural offline voice: Piper neural TTS (recommended for a laptop)

Use Piper instead of eSpeak for a trained neural voice. The setup installs Piper 1.9.1 in an isolated Python environment and downloads Aegis Female Urdu and Lessac English voice models. Downloads are needed only at setup. Model credits: [Aegis by Muhammad Mahwiz Khalil (Proxima AI)](https://huggingface.co/mahwizzzz/piper-voice-ur-aegis-female) (MIT); [Lessac model card](https://huggingface.co/rhasspy/piper-voices/tree/main/en/en_US/lessac/medium). Retain the downloaded license/model notices and review terms for your use.

```bash
sudo apt update
sudo apt install -y python3-venv curl ffmpeg
bash scripts/setup-piper.sh
VOICE_TTS_PROVIDER=piper npm run check:voice -- "السلام علیکم۔ آج ہم مصنوعی ذہانت کے بارے میں بات کریں گے۔"
VOICE_TTS_PROVIDER=piper npm run check:voice -- "This is a natural neural speech test."
VOICE_TTS_PROVIDER=piper PIPER_TTS_LANGUAGE=auto pm2 restart kami-ai-chat-bot --update-env
pm2 save
```

Piper operates locally on CPU. It receives the entire answer over stdin, synthesizes sentences with natural pauses, and returns a single WAV. No cloud speech calls or speech quotas. Gemini/Groq still generate the answer. The existing text fallback and 16 MB WAV/8 MB OGG bounds apply. Quality depends on the model, language and pronunciation; exact Gemini Kore quality is not guaranteed. Automatic mode chooses Urdu for Arabic-script text and English otherwise. Other languages are not reliably supported by these two voices; for those use an appropriate voice or cloud speech. Roman Urdu should be generated in Urdu script for best pronunciation.

Options: `PIPER_TTS_LANGUAGE=auto|ur|en`, `PIPER_LENGTH_SCALE=1.0` (larger is slower, range 0.7–1.5), `PIPER_TTS_TIMEOUT_MS=120000` (up to 300000), `PIPER_PYTHON`, `PIPER_MODEL_DIR`, `PIPER_URDU_MODEL`, `PIPER_ENGLISH_MODEL`. Existing `VOICE_TTS_PROVIDER=local` still selects eSpeak and `cloud` selects Gemini/Groq. Piper does not silently downgrade to eSpeak.


### Expressive Urdu and Hindi: Indic Parler neural voice

Use this quality-oriented offline mode for conversational Urdu and Hindi. It uses [AI4Bharat Indic Parler-TTS](https://huggingface.co/ai4bharat/indic-parler-tts) (Apache-2.0) and a CPU-only PyTorch environment. Setup requires internet and several GB of free disk. Use a laptop with 16 GB RAM rather than an EC2 micro instance. The older Piper model is faster; this approximately 0.9B parameter model can take minutes for longer answers on a low-power CPU. Real-time performance and exact Gemini-like quality are not guaranteed.

```bash
sudo apt update
sudo apt install -y python3-venv git ffmpeg
bash scripts/setup-indic.sh
VOICE_TTS_PROVIDER=indic npm run check:voice -- "السلام علیکم، آج ہم ایک دلچسپ موضوع پر بات کریں گے۔"
VOICE_TTS_PROVIDER=indic npm run check:voice -- "नमस्ते, आज हम एक दिलचस्प विषय पर बात करेंगे।"
VOICE_TTS_PROVIDER=indic pm2 restart kami-ai-chat-bot --update-env
pm2 save
```

The model receives native Urdu or Hindi script and a conversational female voice description. Hindi uses the model's recommended Divya speaker; Urdu uses a generic female voice description because the model card does not specify a recommended named Urdu speaker. Script detection is heuristic, not proof of language. Pakistani Urdu accent is requested through answer wording, but exact accent cannot be guaranteed by a text description. Long replies are synthesized in short segments, then combined in memory into a single WhatsApp voice note. The speech engine runs offline after installation. The normal Gemini/Groq answer-generation APIs are still required.

Options: `INDIC_TTS_DESCRIPTION` overrides the speaking-style description; `INDIC_TTS_THREADS=2` controls CPU threads (1–4); `INDIC_TTS_TIMEOUT_MS=900000` bounds each synthesis (up to 1800000). Only one Indic synthesis runs at a time to reduce memory pressure. The full generated text is used if synthesis fails. Piper now rejects Devanagari rather than attempting it with an English model. To restore faster speech for Urdu/English, set `VOICE_TTS_PROVIDER=piper`. No robotic fallback is automatic.

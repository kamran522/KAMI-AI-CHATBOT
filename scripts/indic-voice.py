"""Offline expressive Urdu/Hindi/English speech using AI4Bharat Indic Parler."""
import contextlib
import io
import os
from pathlib import Path
import re
import sys
import wave

# Keep model and its text encoder in a project-local cache.
os.environ["HF_HOME"] = str(Path(__file__).resolve().parent.parent / ".indic-models")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
DOWNLOAD = len(sys.argv) > 1 and sys.argv[1] == "--download"
if not DOWNLOAD:
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"

MODEL = "ai4bharat/indic-parler-tts"
MAX_WAV = 16 * 1024 * 1024
DESCRIPTIONS = {
    "ur": "A female speaker speaks conversational Urdu in a natural South Asian accent, with gentle expressiveness, a moderate pitch and a relaxed speaking pace. The recording is very clear audio, close up and free of background noise.",
    "hi": "Divya speaks conversational Hindi with a natural Indian accent, gentle expressiveness, a moderate pitch and a relaxed speaking pace. The recording is very clear audio, close up and free of background noise.",
    "en": "Mary speaks in a natural conversational voice, with moderate speed and pitch, gentle expressiveness, very clear audio and no background noise.",
}

def segments(text, limit=200):
    # Preserve every non-whitespace character, preferring sentence boundaries.
    # Short passages reduce the likelihood of skipped words in neural synthesis.
    remaining = text.strip()
    while remaining:
        if len(remaining) <= limit:
            yield remaining
            break
        window = remaining[:limit]
        sentences = list(re.finditer(r"[.!?।۔؟؛]\s+", window))
        spaces = list(re.finditer(r"\s+", window))
        if sentences and sentences[-1].end() >= 45:
            cut = sentences[-1].end()
        elif spaces:
            cut = spaces[-1].end()
        else:
            cut = limit
        yield remaining[:cut].strip()
        remaining = remaining[cut:].lstrip()

def main():
    # Third-party loading progress must never contaminate WAV stdout.
    with contextlib.redirect_stdout(sys.stderr):
        import numpy as np
        import torch
        from parler_tts import ParlerTTSForConditionalGeneration
        from transformers import AutoTokenizer
        torch.set_num_threads(max(1, min(4, int(os.getenv("INDIC_TTS_THREADS", "2")))))
        model = ParlerTTSForConditionalGeneration.from_pretrained(
            MODEL, local_files_only=not DOWNLOAD, attn_implementation="eager"
        ).to("cpu").eval()
        tokenizer = AutoTokenizer.from_pretrained(MODEL, local_files_only=not DOWNLOAD)
        description_tokenizer = AutoTokenizer.from_pretrained(
            model.config.text_encoder._name_or_path, local_files_only=not DOWNLOAD
        )
        if DOWNLOAD:
            print("Indic Parler model and tokenizers cached.")
            return
        language = sys.argv[1]
        data = sys.stdin.buffer.read(64001)
        if not data or len(data) > 64000:
            raise ValueError("Invalid text length")
        text = data.decode("utf-8").strip()
        if not text:
            raise ValueError("Empty text")
        description = os.environ.get("INDIC_TTS_DESCRIPTION", DESCRIPTIONS[language])
        desc = description_tokenizer(description, return_tensors="pt")
        rate = int(model.config.sampling_rate)
        buffer = io.BytesIO()
        total = 0
        with wave.open(buffer, "wb") as wav:
            wav.setparams((1, 2, rate, 0, "NONE", "not compressed"))
            with torch.inference_mode():
                for part in segments(text):
                    prompt = tokenizer(part, return_tensors="pt")
                    generated = model.generate(
                        input_ids=desc.input_ids, attention_mask=desc.attention_mask,
                        prompt_input_ids=prompt.input_ids, prompt_attention_mask=prompt.attention_mask,
                        max_new_tokens=2048,
                    )
                    samples = generated.detach().cpu().float().numpy().reshape(-1)
                    if not samples.size or not np.isfinite(samples).all():
                        raise ValueError("Invalid generated speech")
                    pcm = (np.clip(samples, -1.0, 1.0) * 30000).astype("<i2").tobytes()
                    silence = b"\0" * (int(rate * 0.16) * 2) if total else b""
                    total += len(silence) + len(pcm)
                    if total + 44 > MAX_WAV:
                        raise ValueError("Output too large")
                    wav.writeframesraw(silence + pcm)
            if not total:
                raise ValueError("Empty output")
    sys.stdout.buffer.write(buffer.getvalue())

if __name__ == "__main__":
    main()

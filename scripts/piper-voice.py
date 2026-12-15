"""Local Piper inference. No network, no temporary audio files."""
import io
import sys
import wave

from piper_tts import PiperVoice, SynthesisConfig

MAX_WAV = 16 * 1024 * 1024

def main():
    model, length_scale = sys.argv[1:]
    text = sys.stdin.buffer.read(64001)
    if not text or len(text) > 64000:
        raise ValueError("Invalid input size")
    voice = PiperVoice.load(model, use_cuda=False)
    config = SynthesisConfig(length_scale=float(length_scale), volume=0.90)
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        sample_rate = 0
        total = 0
        for chunk in voice.synthesize(text.decode("utf-8"), syn_config=config):
            pcm = chunk.audio_int16_bytes
            if not sample_rate:
                sample_rate = chunk.sample_rate
                if chunk.sample_width != 2 or chunk.sample_channels != 1:
                    raise ValueError("Expected mono 16-bit PCM")
                wav.setparams((1, 2, sample_rate, 0, "NONE", "not compressed"))
            elif chunk.sample_rate != sample_rate or chunk.sample_width != 2 or chunk.sample_channels != 1:
                raise ValueError("Inconsistent audio format")
            silence = b"\0" * (int(sample_rate * 0.20) * 2) if total else b""
            total += len(pcm) + len(silence)
            if total + 44 > MAX_WAV:
                raise ValueError("Output too large")
            wav.writeframesraw(silence + pcm)
        if not total:
            raise ValueError("Empty output")
    sys.stdout.buffer.write(buffer.getvalue())

if __name__ == "__main__":
    main()

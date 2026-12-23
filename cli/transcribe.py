# Local speech-to-text fallback (no API key): faster-whisper on CPU.
# Usage: python3 transcribe.py file.wav [model]  -> JSON {text, language, speech}
import json, sys, wave
import numpy as np
from faster_whisper import WhisperModel

f = sys.argv[1]
model = sys.argv[2] if len(sys.argv) > 2 else "small"
w = wave.open(f)
a = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32) / 32768
m = WhisperModel(model, device="cpu", compute_type="int8")
# vad_filter drops music-only stretches, which whisper otherwise "hears" as words.
segs, info = m.transcribe(a, vad_filter=True, condition_on_previous_text=False)
segs = [s for s in segs if s.no_speech_prob < 0.6 and s.avg_logprob > -1.0]
print(json.dumps({"text": " ".join(s.text.strip() for s in segs).strip(), "language": info.language,
                  "speech": bool(segs)}, ensure_ascii=False))

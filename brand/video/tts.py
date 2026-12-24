import json, sys, os
import soundfile as sf
import numpy as np
from kokoro_onnx import Kokoro
k = Kokoro('models/kokoro-v1.0.onnx', 'models/voices-v1.0.bin')
s = json.load(open('script.json'))
os.makedirs('vo', exist_ok=True)
only = sys.argv[1:]
out = {}
for sc in s['scenes']:
    if only and sc['id'] not in only: continue
    for i, (disp, spoken) in enumerate(sc['lines']):
        samples, sr = k.create(spoken, voice=s['voice'], speed=1.07 if sc['id'].startswith('p') else 1.0, lang='en-us')
        f = f"vo/{sc['id']}_{i}.wav"
        sf.write(f, samples, sr)
        out[f] = round(len(samples) / sr, 2)
        print(f, out[f], flush=True)

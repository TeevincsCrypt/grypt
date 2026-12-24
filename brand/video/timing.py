import json, soundfile as sf
s = json.load(open('script.json'))
GAP = 0.3
out = {}
for sc in s['scenes']:
    durs = [round(sf.info(f"vo/{sc['id']}_{i}.wav").duration, 3) for i in range(len(sc['lines']))]
    out[sc['id']] = {'lines': durs, 'total': round(sum(durs) + GAP * (len(durs) - 1), 3)}
json.dump(out, open('vo/timing.json', 'w'), indent=1)
print({k: v['total'] for k, v in out.items()}, sum(v['total'] for v in out.values()))

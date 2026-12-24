# Composes the demo video: frames + narration + music + sfx + captions -> grypt-demo.mp4
import json, os, re, subprocess, sys
import numpy as np, soundfile as sf
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
os.chdir(HERE)
SR = 44100
GAP = 0.3
script = json.load(open('script.json'))
LINES = {sc['id']: sc['lines'] for sc in script['scenes']}
timing = json.load(open('vo/timing.json'))

def load_meta(name):
    m = json.load(open(f'rec/{name}/meta.json'))
    m['dir'] = f'rec/{name}'
    return m

def build_mapping(m):
    """Piecewise real->output mapping. Returns (pieces, voice placements, zone intervals)."""
    anchors = sorted(((t, k) for k, t in m['anchors'].items()), key=lambda x: x[0])
    start, end = m['frames'][0][0], max(m['end'], m['frames'][-1][0] + 0.05)
    bounds = [start] + [t for t, _ in anchors] + [end]
    # voice needed after each anchor: anchored line + following unanchored lines of its scene
    need = []
    for t, k in anchors:
        sid, li = k.rsplit('_', 1); li = int(li)
        durs = timing[sid]['lines']
        j = li + 1
        while j < len(durs) and f'{sid}_{j}' not in m['anchors']: j += 1
        need.append(sum(durs[li:j]) + GAP * (j - li - 1) + 0.45)
    zones = [z for z in m['zones'] if z[1] - z[0] > 0.3]
    segs = []  # (r0, r1, o0, o1) linear; r0==r1 means hold
    o = 0.0
    zone_out = []
    for i in range(len(bounds) - 1):
        r0, r1 = bounds[i], bounds[i + 1]
        real = r1 - r0
        target = need[i - 1] if i > 0 else 0.0
        inz = [(max(a, r0), min(b, r1)) for a, b in zones if b > r0 and a < r1]
        totz = sum(b - a for a, b in inz)
        f = 1.0
        if real > target + 1.0 and totz > 0:
            want_z = max(target + 0.6 - (real - totz), 1.2 * len(inz))
            f = min(12.0, max(1.0, totz / want_z))
            if f < 1.25: f = 1.0
        # walk through the piece
        cur = r0
        for a, b in inz + [(r1, r1)]:
            if a > cur:
                segs.append((cur, a, o, o + (a - cur))); o += a - cur
            if b > a:
                d = (b - a) / f
                segs.append((a, b, o, o + d))
                if f > 1.0: zone_out.append((o, o + d, f))
                o += d
            cur = max(cur, b)
        piece_out = sum(s[3] - s[2] for s in segs if s[0] >= r0 and s[1] <= r1)
        if piece_out < target:
            segs.append((r1, r1, o, o + target - piece_out)); o += target - piece_out
    def omap(t):
        # right-continuous: at a hold point returns the end of the hold
        res = 0.0
        for r0, r1, o0, o1 in segs:
            if r0 == r1:
                if t >= r0: res = o1
            elif t >= r1: res = o1
            elif t >= r0: return o0 + (t - r0) * (o1 - o0) / (r1 - r0)
        return res
    def omap_left(t):  # start of a hold (where the anchor's frame first appears)
        best = None
        for r0, r1, o0, o1 in segs:
            if r0 == r1 and abs(t - r0) < 1e-9: best = o0
        return best if best is not None else omap(t)
    voices = []
    last_end = 0.0
    for (t, k) in anchors:
        sid, li = k.rsplit('_', 1); li = int(li)
        durs = timing[sid]['lines']
        at = max(omap(t), last_end + 0.15)
        j = li
        while True:
            voices.append((at, sid, j))
            last_end = at + durs[j]
            j += 1
            if j >= len(durs) or f'{sid}_{j}' in m['anchors']: break
            at = last_end + GAP
    return segs, omap, voices, zone_out, o

def classify(m):
    """Which browser chrome a walkthrough frame needs."""
    first_click = next(e['t'] for e in m['events'] if e['type'] == 'click')
    out = []
    for t, f in m['frames']:
        if t < first_click + 0.4:
            out.append('landing'); continue
        im = Image.open(os.path.join(m['dir'], f)).convert('L').resize((160, 90))
        a = np.asarray(im)
        top = a[0:5, :].mean()  # explorer header is dark teal across the full width
        right = a[0:6, 100:160].mean()
        out.append('explorer' if top < 70 and right < 70 else 'app')
    return out

def composite_walk(m):
    cdir = os.path.join(m['dir'], 'c'); os.makedirs(cdir, exist_ok=True)
    kinds = classify(m)
    bgs = {k: Image.open(f'chrome-{k}.png').convert('RGB') for k in ('landing', 'app', 'explorer')}
    files = []
    for (t, f), k in zip(m['frames'], kinds):
        out = os.path.join(cdir, f)
        if not os.path.exists(out):
            im = bgs[k].copy(); fr = Image.open(os.path.join(m['dir'], f)).convert('RGB'); fr = fr if fr.size == (1600, 900) else fr.resize((1600, 900), Image.LANCZOS); im.paste(fr, (160, 74))
            im.save(out, quality=92)
        files.append(out)
    return files

segments = [('pitch', False), ('walk', True), ('outro', False)]
concat = []
voices_all, zones_all, events_all = [], [], []
t_base = 0.0
for name, framed in segments:
    m = load_meta(name)
    segs, omap, voices, zone_out, total = build_mapping(m)
    files = composite_walk(m) if framed else [os.path.join(m['dir'], f) for _, f in m['frames']]
    times = [omap(t) for t, _ in m['frames']]
    seg_end = max(total, times[-1] + 0.1)
    # tail: let the last voice line finish, then a short pause
    vend = max(a + timing[s]['lines'][j] for a, s, j in voices) if voices else 0
    seg_end = max(seg_end, vend + (1.2 if name != 'outro' else 2.5))
    for i, f in enumerate(files):
        d = (times[i + 1] if i + 1 < len(files) else seg_end) - times[i]
        if d <= 0: continue
        concat.append((os.path.abspath(f), d))
    voices_all += [(t_base + a, s, j) for a, s, j in voices]
    zones_all += [(t_base + a, t_base + b, f) for a, b, f in zone_out]
    for e in m['events']:
        events_all.append((t_base + omap(e['t']), e['type']))
    print(f'{name}: {seg_end:.1f}s, {len(files)} frames, zones {[round(z[2],1) for z in zone_out]}')
    t_base += seg_end
TOTAL = t_base
print(f'TOTAL {TOTAL:.1f}s = {int(TOTAL // 60)}:{TOTAL % 60:04.1f}')

with open('concat.txt', 'w') as fh:
    for f, d in concat:
        fh.write(f"file '{f}'\nduration {d:.5f}\n")
    fh.write(f"file '{concat[-1][0]}'\n")

# ---- audio ---------------------------------------------------------------------
def load(path):
    x, sr = sf.read(path, dtype='float32')
    if x.ndim > 1: x = x.mean(1)
    if sr != SR:
        n = int(len(x) * SR / sr)
        x = np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)
    return x
N = int((TOTAL + 0.5) * SR)
voice = np.zeros(N, np.float32)
for at, s, j in voices_all:
    x = load(f'vo/{s}_{j}.wav'); x = x / (np.abs(x).max() + 1e-9) * 0.85
    i = int(at * SR); voice[i:i + len(x)] += x[:max(0, N - i)]
sfx = np.zeros(N, np.float32)
gains = {'click': 0.22, 'ok': 0.32, 'no': 0.30, 'whoosh': 0.16}
cache = {k: load(f'sfx_{k}.wav') for k in gains}
for at, k in events_all:
    if k not in gains: continue
    x = cache[k] * gains[k]; i = int(at * SR)
    if i < N: sfx[i:i + len(x)] += x[:N - i]
mus, msr = sf.read('music.wav', dtype='float32')
mus = mus.mean(1) if mus.ndim > 1 else mus
if len(mus) < N: mus = np.tile(mus, N // len(mus) + 1)
mus = mus[:N].copy()
# duck under the voice (smoothed envelope)
env = np.abs(voice) > 0.01
win = int(0.25 * SR)
act = np.convolve(env.astype(np.float32), np.ones(win) / win, mode='same') > 0.02
smooth = np.convolve(act.astype(np.float32), np.ones(int(0.35 * SR)) / int(0.35 * SR), mode='same')
mgain = 0.30 - 0.19 * smooth
fade = int(4 * SR); mgain[-fade:] *= np.linspace(1, 0, fade)
mix = voice + sfx + mus * mgain
mix = mix / (np.abs(mix).max() + 1e-9) * 0.92
sf.write('mix.wav', mix, SR)

# ---- captions (ASS) ------------------------------------------------------------
def ts(t):
    h = int(t // 3600); m_ = int(t % 3600 // 60); s = t % 60
    return f'{h}:{m_:02d}:{s:05.2f}'
def chunks(text, limit=86):
    if len(text) <= limit: return [text]
    parts = re.split(r'(?<=[.:;!?,])\s+', text)
    out, cur = [], ''
    for p in parts:
        if cur and len(cur) + 1 + len(p) > limit: out.append(cur); cur = p
        else: cur = f'{cur} {p}'.strip()
    if cur: out.append(cur)
    final = []
    for c in out:
        while len(c) > limit:
            k = c.rfind(' ', 0, limit); final.append(c[:k]); c = c[k + 1:]
        final.append(c)
    return final
ass = ["[Script Info]", "ScriptType: v4.00+", "PlayResX: 1920", "PlayResY: 1080", "WrapStyle: 2", "",
       "[V4+ Styles]",
       "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
       "Style: Cap,Inter,35,&H00FFFFFF,&H00FFFFFF,&H5A0E0B1A,&H00000000,-1,0,0,0,100,100,0,0,3,11,0,2,80,80,16,1",
       "Style: Badge,Inter,26,&H00FFFFFF,&H00FFFFFF,&H302354CB,&H00000000,-1,0,0,0,100,100,0,0,3,10,0,9,0,200,100,1",
       "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"]
for at, s, j in voices_all:
    disp = LINES[s][j][0]
    dur = timing[s]['lines'][j]
    cs = chunks(disp)
    total_chars = sum(len(c) for c in cs)
    t = at
    for c in cs:
        d = dur * len(c) / total_chars
        ass.append(f"Dialogue: 0,{ts(t)},{ts(t + d + 0.12)},Cap,,0,0,0,,{c}")
        t += d
for a, b, f in zones_all:
    if b - a < 0.6: continue
    ass.append(f"Dialogue: 1,{ts(a)},{ts(b)},Badge,,0,0,0,,▶▶  {f:.0f}× speed · waiting for testnet")
open('captions.ass', 'w').write('\n'.join(ass) + '\n')
json.dump({'total': TOTAL, 'voices': voices_all, 'zones': zones_all}, open('timeline.json', 'w'), indent=1)

if '--no-render' in sys.argv: sys.exit(0)
out = sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith('--') else 'grypt-demo.mp4'
cmd = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y',
       '-f', 'concat', '-safe', '0', '-i', 'concat.txt', '-i', 'mix.wav',
       '-vf', 'scale=1920:1080:flags=lanczos,fps=30,format=yuv420p,ass=captions.ass',
       '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-tune', 'stillimage',
       '-af', 'loudnorm=I=-15:TP=-1.5:LRA=11', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
       '-movflags', '+faststart', '-shortest', out]
subprocess.run(cmd, check=True)
print('wrote', out)

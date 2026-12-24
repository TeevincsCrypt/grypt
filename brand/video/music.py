# Procedural background music and UI sounds (original, no samples).
# Calm lo-fi ambient: detuned-saw pad through a lowpass, plucked arpeggio,
# soft kick and shaker. 84 BPM, Am - F - C - G.
import numpy as np, soundfile as sf, sys

SR = 44100
BPM = 84
BEAT = 60 / BPM
DUR = float(sys.argv[1]) if len(sys.argv) > 1 else 300.0
N = int(DUR * SR)
rng = np.random.default_rng(7)

def note(m):  # midi -> Hz
    return 440.0 * 2 ** ((m - 69) / 12)

def lowpass(x, cutoff):
    a = np.exp(-2 * np.pi * cutoff / SR)
    y = np.empty_like(x)
    acc = 0.0
    # vectorised one-pole via lfilter-free recursion in chunks
    for i in range(len(x)):
        acc = (1 - a) * x[i] + a * acc
        y[i] = acc
    return y

def lp_fast(x, cutoff, passes=2):
    # fast approximation: cascaded moving averages (box filters)
    w = max(1, int(SR / cutoff / 2))
    k = np.ones(w) / w
    for _ in range(passes):
        x = np.convolve(x, k, mode='same')
    return x

def saw(f, t, phase=0.0):
    return 2 * ((f * t + phase) % 1.0) - 1

def env_adsr(n, a, d, s, r):
    e = np.ones(n) * s
    A, D, R = int(a * SR), int(d * SR), int(r * SR)
    A = min(A, n); e[:A] = np.linspace(0, 1, A)
    D = min(D, n - A); e[A:A + D] = np.linspace(1, s, D)
    if R and R < n: e[-R:] *= np.linspace(1, 0, R)
    return e

chords = [  # Am, F, C, G (pad voicings, midi)
    [57, 60, 64, 69], [53, 57, 60, 65], [55, 60, 64, 67], [55, 59, 62, 67]]
bass = [45, 41, 48, 43]
arp_notes = [
    [69, 72, 76, 72, 81, 76, 72, 76], [65, 69, 72, 69, 77, 72, 69, 72],
    [67, 72, 76, 72, 79, 76, 72, 76], [67, 71, 74, 71, 79, 74, 71, 74]]

bar = 4 * BEAT
L = np.zeros(N); R = np.zeros(N)
nbars = int(np.ceil(DUR / bar))
for b in range(nbars):
    ci = b % 4
    s0 = int(b * bar * SR)
    n = int(bar * SR) + int(0.8 * SR)
    t = np.arange(n) / SR
    # pad
    pad = np.zeros(n)
    for m in chords[ci]:
        f = note(m)
        pad += saw(f * 0.997, t) + saw(f * 1.003, t, 0.3)
    pad = lp_fast(pad, 900) * env_adsr(n, 0.6, 0.4, 0.8, 0.9) * 0.035
    # bass (sine + soft 2nd harmonic)
    fb = note(bass[ci])
    bs = (np.sin(2 * np.pi * fb * t) + 0.25 * np.sin(4 * np.pi * fb * t)) * env_adsr(n, 0.02, 0.3, 0.6, 0.6) * 0.09
    seg = slice(s0, min(N, s0 + n))
    m = seg.stop - seg.start
    L[seg] += (pad + bs)[:m]; R[seg] += (pad * 0.92 + bs)[:m]
    # arpeggio: 8 eighth notes per bar, pluck
    for k, mm in enumerate(arp_notes[ci]):
        st = s0 + int(k * BEAT / 2 * SR)
        nn = int(0.9 * SR)
        tt = np.arange(nn) / SR
        f = note(mm)
        pl = (np.sin(2 * np.pi * f * tt) + 0.3 * np.sin(4 * np.pi * f * tt)) * np.exp(-tt * 5.5) * np.minimum(1, tt / 0.004) * 0.028
        pan = 0.5 + 0.35 * np.sin(k * 0.9)
        e = min(N, st + nn)
        L[st:e] += pl[:e - st] * (1 - pan) * 2
        R[st:e] += pl[:e - st] * pan * 2
    # drums: soft kick on 1 and 3, shaker on off-beats
    for beat in range(4):
        st = s0 + int(beat * BEAT * SR)
        if beat in (0, 2):
            nn = int(0.35 * SR); tt = np.arange(nn) / SR
            f = 50 + 70 * np.exp(-tt * 30)
            kick = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-tt * 9) * np.minimum(1, tt / 0.003) * 0.16
            e = min(N, st + nn); L[st:e] += kick[:e - st]; R[st:e] += kick[:e - st]
        st2 = st + int(BEAT / 2 * SR)
        nn = int(0.06 * SR)
        sh = rng.standard_normal(nn) * np.exp(-np.arange(nn) / SR * 60) * 0.012
        sh = sh - lp_fast(sh, 3000, 1)
        e = min(N, st2 + nn)
        if st2 < N: L[st2:e] += sh[:e - st2] * 0.8; R[st2:e] += sh[:e - st2]

# fade in/out
fi, fo = int(3 * SR), int(5 * SR)
L[:fi] *= np.linspace(0, 1, fi); R[:fi] *= np.linspace(0, 1, fi)
L[-fo:] *= np.linspace(1, 0, fo); R[-fo:] *= np.linspace(1, 0, fo)
mix = np.stack([L, R], 1)
mix /= np.max(np.abs(mix)) / 0.8
sf.write('music.wav', mix.astype(np.float32), SR)

# --- UI sounds ---------------------------------------------------------------
def write(name, x):
    sf.write(name, (x / np.max(np.abs(x)) * 0.6).astype(np.float32), SR)

t = np.arange(int(0.05 * SR)) / SR
click = np.sin(2 * np.pi * 1800 * t) * np.exp(-t * 120) + rng.standard_normal(len(t)) * np.exp(-t * 300) * 0.3
write('sfx_click.wav', click)

def tone(f, d, decay):
    tt = np.arange(int(d * SR)) / SR
    return (np.sin(2 * np.pi * f * tt) + 0.2 * np.sin(4 * np.pi * f * tt)) * np.exp(-tt * decay)

ok = np.zeros(int(0.7 * SR))
a = tone(note(76), 0.5, 7); b = tone(note(83), 0.55, 6)
ok[:len(a)] += a; ok[int(0.11 * SR):int(0.11 * SR) + len(b)] += b
write('sfx_ok.wav', ok)

no = np.zeros(int(0.6 * SR))
a = tone(note(57), 0.25, 9); b = tone(note(53), 0.35, 8)
no[:len(a)] += a; no[int(0.14 * SR):int(0.14 * SR) + len(b)] += b
write('sfx_no.wav', no)

tt = np.arange(int(0.5 * SR)) / SR
whoosh = rng.standard_normal(len(tt)) * np.sin(np.pi * tt / tt[-1]) ** 2
whoosh = lp_fast(whoosh, 1500) * 0.5
write('sfx_whoosh.wav', whoosh)
print('ok')

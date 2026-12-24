# Demo video

`grypt-demo.mp4` (3:41, 1080p) is a 70-second pitch followed by a recorded walkthrough on Stellar testnet. The walkthrough creates an account, delegates to an agent, pays the test shop over x402, has an over-budget purchase refused, proves the payment on Stellar Expert, freezes the account and unfreezes it. Every transaction in it is real.

The MP4 is not committed (it is about 21 MB); this folder holds what produces it. `grypt-demo.srt` holds the captions for upload sites.

| File | Role |
| --- | --- |
| `script.json` | Narration: caption text and the spelling sent to the voice, per scene |
| `tts.py`, `timing.py` | Voice with Kokoro-82M (open-weight, runs offline), then per-line durations |
| `music.py` | Original background music and UI sounds, generated in code |
| `pitch.html`, `rec_pitch.cjs` | Pitch and outro slides, recorded in step with the narration |
| `rec_walk.cjs` | Playwright walkthrough with a CDP screencast against a local `dashboard/server.js` (same build as grypt.vercel.app) |
| `chrome.html`, `chrome.cjs` | Browser-window frame around the walkthrough |
| `compose.py` | Lines voice up with the recording, fast-forwards (labelled) through testnet waits, ducks the music, burns in captions, encodes with ffmpeg |

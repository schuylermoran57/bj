const STORAGE_KEY = 'freebj.pvp.soundMuted';

let audioCtx: AudioContext | null = null;
let mutedCache: boolean | null = null;

function readInitialMuted(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function isPvpSoundMuted(): boolean {
  if (mutedCache === null) {
    mutedCache = readInitialMuted();
  }
  return mutedCache;
}

export function togglePvpSoundMuted(): boolean {
  const next = !isPvpSoundMuted();
  mutedCache = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, next ? '1' : '0');
  } catch {
    // Ignore storage failures in restricted contexts.
  }
  return next;
}

function getContext(): AudioContext | null {
  if (isPvpSoundMuted()) return null;
  try {
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    if (!audioCtx) audioCtx = new Ctor();
    if (audioCtx.state === 'suspended') {
      void audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  } catch {
    return null;
  }
}

function tone(
  freq: number,
  durationSec: number,
  type: OscillatorType = 'triangle',
  gainPeak = 0.06,
  delaySec = 0,
): void {
  const ctx = getContext();
  if (!ctx) return;
  try {
    const now = ctx.currentTime + delaySec;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + durationSec + 0.02);
  } catch {
    // Ignore audio errors in headless or locked contexts.
  }
}

export function playCardDealSfx(): void {
  tone(520, 0.06, 'triangle', 0.045, 0);
  tone(660, 0.06, 'triangle', 0.035, 0.055);
}

export function playHitSfx(): void {
  tone(610, 0.075, 'triangle', 0.05, 0);
}

export function playStandSfx(): void {
  tone(392, 0.09, 'sine', 0.045, 0);
}

export function playWinSfx(): void {
  tone(523.25, 0.11, 'triangle', 0.06, 0);
  tone(659.25, 0.11, 'triangle', 0.06, 0.08);
  tone(783.99, 0.18, 'triangle', 0.065, 0.16);
}

export function playLoseSfx(): void {
  tone(330, 0.14, 'sawtooth', 0.04, 0);
  tone(246.94, 0.22, 'sawtooth', 0.04, 0.11);
}

export function playPushSfx(): void {
  tone(440, 0.1, 'sine', 0.045, 0);
  tone(440, 0.12, 'sine', 0.04, 0.11);
}

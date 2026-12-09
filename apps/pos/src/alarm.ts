// The sound for orders and calls that wait for a person.
import { useEffect, useRef, useState } from 'react';

const MUTED = 'alarm-muted';
const AGAIN_MS = 20_000;
let audio: AudioContext | null = null;

/** Two rising notes, twice. Short, and unlike a phone call or a payment machine. */
function ring(context: AudioContext) {
  for (const [start, pitch] of [
    [0, 784],
    [0.16, 1175],
    [0.5, 784],
    [0.66, 1175],
  ] as const) {
    const at = context.currentTime + start;
    const tone = context.createOscillator();
    const volume = context.createGain();
    tone.type = 'triangle';
    tone.frequency.value = pitch;
    volume.gain.setValueAtTime(0.0001, at);
    volume.gain.exponentialRampToValueAtTime(0.7, at + 0.02);
    volume.gain.exponentialRampToValueAtTime(0.0001, at + 0.3);
    tone.connect(volume).connect(context.destination);
    tone.start(at);
    tone.stop(at + 0.32);
  }
}

/**
 * Rings when `waiting` grows, and unless `again` is false, every 20 seconds until nothing waits. Browsers
 * allow sound only after a tap, so `blocked` tells the screen to ask for one.
 */
export function useAlarm(waiting: number, active: boolean, again = true) {
  const [blocked, setBlocked] = useState(false);
  const [muted, setMuted] = useState(() => localStorage.getItem(MUTED) === '1');
  const before = useRef(0);
  const on = active && !muted;

  useEffect(() => {
    // Without sound the number on the screen still tells. It must never stop the till.
    if (!on || typeof AudioContext === 'undefined') return;
    audio ??= new AudioContext();
    const context = audio;
    const check = () => setBlocked(context.state !== 'running');
    const allow = () => void context.resume().then(check, check);
    allow();
    check();
    context.addEventListener('statechange', check);
    window.addEventListener('pointerdown', allow);
    window.addEventListener('keydown', allow);
    return () => {
      context.removeEventListener('statechange', check);
      window.removeEventListener('pointerdown', allow);
      window.removeEventListener('keydown', allow);
    };
  }, [on]);

  const grew = waiting > before.current;
  useEffect(() => {
    before.current = waiting;
    if (!on || !waiting) return;
    const play = () => {
      if (audio?.state === 'running') ring(audio);
    };
    if (grew) play();
    if (!again) return;
    const timer = setInterval(play, AGAIN_MS);
    return () => clearInterval(timer);
    // `grew` belongs to this value of `waiting`, and must not restart the timer by itself.
  }, [waiting, on, again]);

  return {
    blocked: on && blocked,
    muted,
    setMuted(next: boolean) {
      localStorage.setItem(MUTED, next ? '1' : '0');
      setMuted(next);
    },
  };
}

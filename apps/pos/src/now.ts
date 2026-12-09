import { useEffect, useState } from 'react';

/** The time, refreshed often enough for a display in minutes. */
export function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 20_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** A tablet with a slow clock must not show a negative time. */
export const minutesSince = (since: string, now: number) => Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));

/** 72 minutes → '1:12'. */
export function elapsed(since: string, now: number) {
  const minutes = minutesSince(since, now);
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

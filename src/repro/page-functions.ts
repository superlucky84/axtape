/**
 * Functions that run in the replayed page. The exported Playwright test contains their source, so
 * they must not use anything from outside of themselves.
 */

/** Tell the test about every `popstate`, before the app hears of it. */
export function reportMoves(binding: string): void {
  if (self !== top) return;
  addEventListener('popstate', () => (window as unknown as Record<string, (arg: string) => void>)[binding]!(''), true);
}

/** Find the history entry of a recorded back or forward move. */
export function findEntry(place: string[]): { key: string; sameDocument: boolean } | null {
  interface Entry { index: number; url: string | null; key: string; sameDocument: boolean }
  const { navigation } = window as unknown as { navigation: { entries(): Entry[]; currentEntry: Entry } };
  const from = navigation.currentEntry.index;
  const distance = (entry: Entry) => Math.abs(entry.index - from);
  const placeOf = ({ url }: Entry) => {
    const { pathname, hash, searchParams } = new URL(url!);
    return [pathname, (hash.match(/^#!?\/[^#?=]*/) ?? '') + '', [...searchParams.keys()].join('&')];
  };
  // Older tapes have less than the whole place.
  for (let parts = place.length; parts > 0; parts--) {
    const [entry] = navigation
      .entries()
      .filter(e => e.index !== from && e.url && placeOf(e).slice(0, parts).every((part, i) => part === place[i]))
      .sort((a, b) => distance(a) - distance(b) || a.index - b.index);
    if (entry) return { key: entry.key, sameDocument: entry.sameDocument };
  }
  return null;
}

export function goToEntry(key: string): void {
  interface Moves { traverseTo(key: string): Record<'committed' | 'finished', Promise<unknown>> }
  const { committed, finished } = (window as unknown as { navigation: Moves }).navigation.traverseTo(key);
  // The app may stop the move.
  committed.catch(() => {});
  finished.catch(() => {});
}

/**
 * What to enter in place of a recorded input: a text, the index of an option, or nothing when a
 * click on the tape does it. The tape has the length of the input only.
 */
export function placeholderFor(el: Element, length: number): string | number | null {
  const text = 'a'.repeat(Math.min(length, 24));
  if (el instanceof HTMLSelectElement) {
    const other = [...el.options].findIndex((option, i) => i !== el.selectedIndex && !option.disabled);
    return other < 0 ? null : other;
  }
  if (!(el instanceof HTMLInputElement)) return text;
  if (/^(checkbox|radio|file)$/.test(el.type)) return null;
  if (el.type === 'range') {
    const min = el.min || '0';
    return el.value === min ? String(Number(min) + (Number(el.step) || 1)) : min;
  }
  if (!length) return '';
  const samples: Record<string, string> = {
    number: '1'.repeat(text.length),
    date: '2000-01-01',
    'datetime-local': '2000-01-01T00:00',
    month: '2000-01',
    week: '2000-W01',
    time: '12:00',
    color: '#123456',
  };
  return samples[el.type] ?? text;
}

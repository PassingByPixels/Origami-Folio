/* The workspace watcher debounces per path: two decks saved inside the window must both fire. */
import { describe, expect, it, vi } from 'vitest';
import { perFileDebounce } from '../src/server';

describe('per-file debounce', () => {
  it('fires both paths saved inside the window, and only once per path', () => {
    vi.useFakeTimers();
    const fired: string[] = [];
    const d = perFileDebounce((key) => fired.push(key), 120);
    d.poke('a.origami.html');
    d.poke('b.origami.html');
    vi.advanceTimersByTime(119);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fired.sort()).toEqual(['a.origami.html', 'b.origami.html']);

    // a burst on one path is one update, not two
    d.poke('a.origami.html');
    d.poke('a.origami.html');
    vi.advanceTimersByTime(120);
    expect(fired.filter((k) => k === 'a.origami.html')).toHaveLength(2);

    d.clear();
    vi.useRealTimers();
  });
});

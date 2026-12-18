import { RingBuffer, redactSensitiveText, type BugTapeAdapter } from '@bugtape/core';

export interface StateRefWriteEntry {
  t: number;
  path: string;
  prevType: string;
  nextType: string;
  summary?: string;
}

export interface StateRefDraftLike {
  isDirty: () => boolean;
  changes: () => unknown;
}

export interface StateRefAdapterOptions {
  maxWrites?: number;
  /** Include redacted scalar previews in write journal entries (default: false — types/paths only). */
  includeValuePreview?: boolean;
}

export interface StateRefBugTapeAdapter extends BugTapeAdapter {
  recordWrite: (path: string, prev: unknown, next: unknown) => void;
  attachDraft: (name: string, draft: StateRefDraftLike) => () => void;
  clear: () => void;
}

function summarizeType(val: unknown): string {
  if (val === null) return 'null';
  if (Array.isArray(val)) return `array(${val.length})`;
  return typeof val;
}

function extractChangedPaths(changes: unknown): string[] {
  if (!changes) return [];
  if (Array.isArray(changes)) {
    return changes.slice(0, 20).map(item => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object' && 'path' in item) {
        const p = (item as { path: unknown }).path;
        return Array.isArray(p) ? p.join('.') : String(p);
      }
      return 'unknown';
    });
  }
  if (typeof changes === 'object') {
    return Object.keys(changes as Record<string, unknown>).slice(0, 20);
  }
  return [];
}

export function createStateRefAdapter(options: StateRefAdapterOptions = {}): StateRefBugTapeAdapter {
  const writes = new RingBuffer<StateRefWriteEntry>(options.maxWrites ?? 50);
  const drafts = new Map<string, StateRefDraftLike>();
  const t0 = Date.now();

  return {
    name: 'state-ref',

    recordWrite(path: string, prev: unknown, next: unknown) {
      const entry: StateRefWriteEntry = {
        t: Date.now() - t0,
        path,
        prevType: summarizeType(prev),
        nextType: summarizeType(next),
      };
      if (options.includeValuePreview && (typeof next === 'string' || typeof next === 'number' || typeof next === 'boolean')) {
        entry.summary = redactSensitiveText(String(next), 40);
      }
      writes.push(entry);
    },

    attachDraft(name: string, draft: StateRefDraftLike) {
      drafts.set(name, draft);
      return () => {
        drafts.delete(name);
      };
    },

    clear() {
      writes.clear();
    },

    captureTurnTrace() {
      const activeDrafts = Array.from(drafts.entries()).map(([name, draft]) => ({
        name,
        isDirty: draft.isDirty(),
        changedPaths: extractChangedPaths(draft.changes()),
      }));
      return {
        recentWrites: writes.toArray(),
        activeDrafts,
      };
    },
  };
}

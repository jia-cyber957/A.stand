import fs from 'node:fs';

/** Bounded read-only text cache. Stat on every read, including after clock rollback. */
export function createFileReadCache(maxEntries = 64) {
  const entries = new Map();
  return (file) => {
    try {
      const stat = fs.statSync(file);
      const key = `${stat.mtimeMs}:${stat.size}:${stat.ctimeMs}:${stat.ino}`;
      const previous = entries.get(file);
      if (previous?.key === key) return previous.text;
      const text = fs.readFileSync(file, 'utf8');
      entries.delete(file);
      entries.set(file, { key, text });
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      return text;
    } catch (error) {
      entries.delete(file);
      throw error;
    }
  };
}

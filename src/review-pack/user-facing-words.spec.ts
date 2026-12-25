import * as fs from 'fs';
import * as path from 'path';

/**
 * The firm says "draggers". `topDetractors` survives as a field name between
 * the API and the web app; in anything a person reads the word may not appear.
 */
const SRC = path.resolve(__dirname, '..');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.ts$/.test(entry.name) && !/\.spec\.ts$/.test(entry.name) ? [file] : [];
  });
}

describe('wording', () => {
  it('never calls a holding a detractor', () => {
    const found = sources(SRC).flatMap((file) =>
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .map((line, i) => ({ line, at: `${path.relative(SRC, file)}:${i + 1}` }))
        // The field name, and the one line that translates older packs.
        .filter(({ line }) => /detractor/i.test(line.replace(/\btopDetractors\b/g, '').replace('/detractor/g', '')))
        .map(({ line, at }) => `${at} ${line.trim()}`),
    );
    expect(found).toEqual([]);
  });
});

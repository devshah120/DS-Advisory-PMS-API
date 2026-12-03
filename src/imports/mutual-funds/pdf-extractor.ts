import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { PdfPasswordError, TextItem, extractPositionedText } from '../../holdings/contract-note/pdf-text';
import { CasStatement, RawTable, tableFromLines } from './mf-statement';

export type PdfExtraction =
  | CasStatement
  | {
      tier: 'pdf-tables';
      source: string;
      tables: RawTable[];
      warnings: string[];
      /** Why casparser passed on the file, when it ran. */
      casNote?: string | null;
    };

export class StatementPasswordError extends Error {}

const TIMEOUT_MS = 90_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const logger = new Logger('MfPdfExtractor');

function pythonCommand(): string {
  return process.env.MF_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
}

function scriptPath(): string {
  return process.env.MF_EXTRACTOR || join(process.cwd(), 'python', 'mf_extract.py');
}

interface PythonResult {
  error?: 'password' | 'unreadable' | 'bad-input' | 'crash';
  message?: string;
  tier?: 'cas' | 'pdf-tables';
  source?: string;
  tables?: Array<{ page: number; strategy: string; rows: string[][] }>;
  lines?: string[];
  casNote?: string | null;
  [key: string]: unknown;
}

/**
 * Runs python/mf_extract.py on the PDF, piping the bytes in on stdin: the
 * statement is never written to disk, so there is nothing to delete after.
 * Resolves null when Python or its packages are not installed on this host.
 */
function runPython(pdf: Buffer, password: string | undefined): Promise<PythonResult | null> {
  const script = scriptPath();
  if (!existsSync(script)) return Promise.resolve(null);

  return new Promise((resolve, reject) => {
    // -I: isolated mode, so nothing on the working directory's path can shadow
    // a module the extractor imports.
    const child = spawn(pythonCommand(), ['-I', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '', PYTHONIOENCODING: 'utf-8', SYSTEMROOT: process.env.SYSTEMROOT ?? '' },
      windowsHide: true,
    });

    const out: Buffer[] = [];
    let size = 0;
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Reading the PDF took too long'));
    }, TIMEOUT_MS);

    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === 'ENOENT') resolve(null);
      else reject(error);
    });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        child.kill('SIGKILL');
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    child.on('close', () => {
      clearTimeout(timer);
      const text = Buffer.concat(out).toString('utf8').trim();
      if (!text) {
        // casparser/pdfplumber not installed raises before any JSON is printed.
        if (/ModuleNotFoundError|No module named/.test(stderr)) {
          logger.warn(`PDF extractor dependencies missing: ${stderr.split('\n').slice(-2).join(' ')}`);
          return resolve(null);
        }
        return reject(new Error(`The PDF extractor failed: ${stderr.slice(-300) || 'no output'}`));
      }
      try {
        resolve(JSON.parse(text) as PythonResult);
      } catch {
        reject(new Error('The PDF extractor returned unreadable output'));
      }
    });

    child.stdin.on('error', () => undefined);
    child.stdin.write(`${JSON.stringify({ password: password ?? '' })}\n`);
    child.stdin.end(pdf);
  });
}

/**
 * Rows of text from pdf.js positions: items sharing a baseline form a line, and
 * a horizontal gap wider than about two characters starts a new cell. The
 * fallback for a host without Python, and good enough for most statements that
 * print their holdings as an aligned table.
 */
export function linesFromPositions(pages: TextItem[][]): string[] {
  const lines: string[] = [];
  for (const items of pages) {
    const rows = new Map<number, TextItem[]>();
    for (const it of items) {
      const key = Math.round(it.y / 2.5);
      rows.set(key, [...(rows.get(key) ?? []), it]);
    }
    for (const key of [...rows.keys()].sort((a, b) => b - a)) {
      const row = rows.get(key)!.sort((a, b) => a.x - b.x);
      let line = '';
      let end = -Infinity;
      for (const it of row) {
        const gap = it.x - end;
        line += line ? (gap > 8 ? '   ' : ' ') : '';
        line += it.str;
        end = it.x + it.width;
      }
      if (line.trim()) lines.push(line);
    }
  }
  return lines;
}

/**
 * Tier 1 (casparser) then tier 2 (pdfplumber tables), through Python; tier 2
 * through pdf.js when Python is not available here.
 */
export async function extractPdf(pdf: Buffer, password: string | undefined): Promise<PdfExtraction> {
  const result = await runPython(pdf, password);

  if (result?.error === 'password') throw new StatementPasswordError(result.message ?? 'Wrong password');
  if (result?.error) throw new Error(result.message ?? 'Could not read the PDF');

  if (result?.tier === 'cas') return result as unknown as CasStatement;

  if (result?.tier === 'pdf-tables') {
    const tables: RawTable[] = (result.tables ?? []).map((t) => ({
      rows: t.rows,
      label: `Page ${t.page} (${t.strategy === 'lines' ? 'ruled table' : 'aligned text'})`,
    }));
    if (result.lines?.length) tables.push(tableFromLines(result.lines));
    return { tier: 'pdf-tables', source: 'PDF', tables, warnings: [], casNote: result.casNote ?? null };
  }

  // No Python on this host.
  let pages: TextItem[][];
  try {
    pages = await extractPositionedText(pdf, password);
  } catch (error) {
    if (error instanceof PdfPasswordError) throw new StatementPasswordError(error.message);
    throw error;
  }
  return {
    tier: 'pdf-tables',
    source: 'PDF',
    tables: [tableFromLines(linesFromPositions(pages))],
    warnings: [
      'CAS parsing is unavailable on this server (Python extractor not installed) — the PDF was read as a plain table.',
    ],
  };
}

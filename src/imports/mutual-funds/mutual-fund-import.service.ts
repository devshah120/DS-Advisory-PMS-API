import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import * as XLSX from 'xlsx';
import { PrismaService } from '../../common/prisma/prisma.service';
import { Actor, assertCanAccessClient } from '../../common/ownership-scope';
import { isMutualFundSymbol } from '../../common/asset-class';
import { HoldingsService } from '../../holdings/holdings.service';
import { istDay } from '../../holdings/ledger-replay';
import { BulkImportRowResult, BulkImportSummary } from '../../holdings/dto/bulk-import-result.dto';
import { TransactionsService } from '../../transactions/transactions.service';
import { AmfiService } from '../../market/amfi/amfi.service';
import { AmfiScheme, MATCH_THRESHOLD, pickPlanByNav } from '../../market/amfi/amfi-master';
import { CommitMutualFundsDto, MutualFundRowDto } from './dto/commit-mutual-funds.dto';
import {
  ColumnMapping,
  DetectedTable,
  FIELD_LABELS,
  MF_FIELDS,
  RawTable,
  StatementRow,
  assignSequence,
  chooseTable,
  emptyMapping,
  findAsOfDate,
  inferMode,
  isUsableMapping,
  mfReference,
  parseStatementDate,
  rowHash,
  rowsFromCas,
  rowsFromTable,
} from './mf-statement';
import { StatementPasswordError, extractPdf } from './pdf-extractor';

export type FileKind = 'pdf' | 'csv' | 'xlsx';
export type ImportMode = 'transactions' | 'holdings';

export interface PreviewOptions {
  password?: string;
  /** A column mapping the reviewer set by hand, replacing the detected one. */
  mapping?: Partial<ColumnMapping>;
  /** Overrides the detected mode (a dated snapshot read as a history, say). */
  mode?: ImportMode;
  /** When given, rows already on this client's ledger are flagged. */
  clientId?: string;
}

export interface SchemeOption {
  isin: string;
  schemeCode: string;
  name: string;
  nav: number | null;
  navDate: string | null;
  category: string;
  amc: string;
}

export interface MfPreviewRow extends Omit<StatementRow, 'isin'> {
  /** Resolved ISIN — what the row will be booked under. */
  isin: string | null;
  /** ISIN as printed on the statement, before resolution. */
  statementIsin: string | null;
  resolvedName: string | null;
  /** `nav`: the name left the plan open and the statement's value per unit settled it. */
  resolution: 'isin' | 'amfi-code' | 'name' | 'nav' | 'ambiguous' | 'unresolved';
  matchScore: number | null;
  alternatives: SchemeOption[];
  latestNav: number | null;
  category: string | null;
  seq: number;
  /** Set when a client was named and this row is already on its ledger. */
  duplicate: 'imported' | 'manual' | 'held' | null;
}

export interface MfPreview {
  fileKind: FileKind;
  tier: 'cas' | 'pdf-tables' | 'table';
  source: string | null;
  mode: ImportMode;
  investorName: string | null;
  statementPeriod: { from?: string; to?: string } | null;
  /** True when a snapshot has rows without a date: the reviewer must set one. */
  needsAsOfDate: boolean;
  /** The statement's own as-of date, when it states one. */
  suggestedAsOfDate: string | null;
  rows: MfPreviewRow[];
  warnings: string[];
  /** Present for generic tables: what the column-mapping step needs. */
  table: {
    label: string;
    headers: string[];
    sample: string[][];
    mapping: ColumnMapping;
    recognised: boolean;
    fields: { key: string; label: string }[];
  } | null;
}

const MAX_PREVIEW_SAMPLE = 8;

function fileKindOf(name: string, mime: string | undefined): FileKind | null {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === 'csv' || ext === 'txt' || mime === 'text/csv') return 'csv';
  if (['xlsx', 'xls', 'xlsm', 'ods'].includes(ext)) return 'xlsx';
  return null;
}

/** "Direct", "Regular" or the plan's name, for a note a reviewer reads. */
function planLabel(name: string): string {
  const plan = /\b(direct|regular)\b/i.exec(name)?.[1];
  return plan ? plan[0].toUpperCase() + plan.slice(1).toLowerCase() : name;
}

function toOption(s: AmfiScheme, isin?: string): SchemeOption {
  return {
    isin: isin ?? s.isins[0],
    schemeCode: s.schemeCode,
    name: s.name,
    nav: s.nav,
    navDate: s.navDate,
    category: s.category,
    amc: s.amc,
  };
}

/**
 * Imports mutual fund holdings and transactions from any statement: a CAMS /
 * KFintech / NSDL / CDSL CAS, any other PDF with a holdings or transaction
 * table, or any CSV / Excel export.
 *
 * Two steps, like the contract-note import. `preview` reads the file in
 * memory, resolves every row to an AMFI plan and writes nothing; the uploaded
 * bytes are dropped when the request ends (memory storage, and the PDF goes to
 * the Python extractor over a pipe), so nothing is retained. `commit` books the
 * reviewed rows through HoldingsService.recordTrade — the same ledger path as
 * every other trade — under a deterministic reference, so a row seen before is
 * skipped however many statements it appears in.
 */
@Injectable()
export class MutualFundImportService {
  private readonly logger = new Logger(MutualFundImportService.name);

  constructor(
    private prisma: PrismaService,
    private holdings: HoldingsService,
    private transactions: TransactionsService,
    private amfi: AmfiService,
  ) {}

  async searchSchemes(query: string): Promise<SchemeOption[]> {
    const results = await this.amfi.search(query);
    const upper = query.trim().toUpperCase();
    return results.map((s) => toOption(s, s.isins.includes(upper) ? upper : undefined));
  }

  /**
   * One fund named by the universal file import, matched exactly as a statement
   * row is: ISIN, then AMFI code, then name, with the plan settled by value.
   */
  async matchFund(fund: {
    isin: string | null;
    amfiCode: string | null;
    name: string;
    units: number | null;
    currentValue: number | null;
    date: string | null;
  }): Promise<Pick<MfPreviewRow, 'isin' | 'resolvedName' | 'resolution' | 'alternatives' | 'notes'>> {
    const row: StatementRow = {
      line: 1,
      kind: 'HOLDING',
      side: 'BUY',
      rawType: null,
      date: fund.date,
      schemeName: fund.name,
      folio: null,
      isin: fund.isin,
      amfiCode: fund.amfiCode,
      units: fund.units,
      nav: null,
      amount: null,
      charges: 0,
      currentValue: fund.currentValue,
      issues: [],
      notes: [],
      include: true,
    };
    return (await this.resolve([row], null))[0];
  }

  async preview(
    file: Buffer,
    fileName: string,
    mime: string | undefined,
    options: PreviewOptions,
    actor: Actor,
  ): Promise<MfPreview> {
    const kind = fileKindOf(fileName, mime);
    if (!kind) {
      throw new BadRequestException('Upload a PDF, CSV or Excel (.xlsx / .xls) statement');
    }

    let tier: MfPreview['tier'];
    let source: string | null = null;
    let mode: ImportMode;
    let rows: StatementRow[];
    let warnings: string[] = [];
    let investorName: string | null = null;
    let statementPeriod: MfPreview['statementPeriod'] = null;
    let table: MfPreview['table'] = null;
    let statementAsOf: string | null = null;

    if (kind === 'pdf') {
      let extracted;
      try {
        extracted = await extractPdf(file, options.password);
      } catch (error) {
        if (error instanceof StatementPasswordError) {
          throw new BadRequestException(
            options.password
              ? 'That password did not open the PDF. CAS statements use your PAN in capitals.'
              : 'This PDF is password-protected. Enter its password (a CAS uses your PAN in capitals).',
          );
        }
        throw new BadRequestException(`Could not read the PDF: ${(error as Error).message}`);
      }

      if (extracted.tier === 'cas') {
        tier = 'cas';
        source = extracted.source;
        warnings = [...(extracted.warnings ?? [])];
        investorName = extracted.investorName ?? null;
        statementPeriod = extracted.statementPeriod ?? null;
        const read = rowsFromCas(extracted);
        rows = read.rows;
        mode = read.mode;
      } else {
        tier = 'pdf-tables';
        source = 'PDF statement';
        warnings = [...extracted.warnings];
        ({ rows, mode, table, asOf: statementAsOf } = this.readTables(extracted.tables, options));
      }
    } else {
      tier = 'table';
      source = kind === 'csv' ? 'CSV file' : 'Excel workbook';
      ({ rows, mode, table, asOf: statementAsOf } = this.readTables(this.sheetTables(file, kind), options));
    }

    if (!rows.length && !table) {
      throw new BadRequestException(
        'No mutual fund rows were found. The file needs a table with a scheme name or ISIN column.',
      );
    }

    const statementDate =
      (statementPeriod?.to ? parseStatementDate(statementPeriod.to) : null) ?? statementAsOf;
    const resolved = await this.resolve(rows, statementDate);
    const sequences = assignSequence(resolved);
    let previewRows: MfPreviewRow[] = resolved.map(
      (r, i): MfPreviewRow => ({ ...r, seq: sequences[i], duplicate: null }),
    );

    if (options.clientId) previewRows = await this.flagDuplicates(previewRows, mode, options.clientId, actor);

    const suggestedAsOfDate =
      (statementPeriod?.to ? parseStatementDate(statementPeriod.to) : null) ??
      statementAsOf ??
      (mode === 'holdings' ? previewRows.find((r) => r.date)?.date ?? null : null);

    return {
      fileKind: kind,
      tier,
      source,
      mode,
      investorName,
      statementPeriod,
      needsAsOfDate: mode === 'holdings' && previewRows.some((r) => !r.date),
      suggestedAsOfDate,
      rows: previewRows,
      warnings,
      table,
    };
  }

  /** Every sheet of a CSV/Excel file as a raw table. */
  private sheetTables(file: Buffer, kind: 'csv' | 'xlsx'): RawTable[] {
    let wb: XLSX.WorkBook;
    try {
      // CSV is read raw so "1,00,036.00" stays text for the Indian number
      // parser, instead of being half-read by the spreadsheet engine.
      wb = XLSX.read(file, kind === 'csv' ? { type: 'buffer', raw: true } : { type: 'buffer' });
    } catch (error) {
      throw new BadRequestException(`Could not read the file: ${(error as Error).message}`);
    }
    return wb.SheetNames.map((name) => ({
      label: kind === 'csv' ? 'CSV' : name,
      rows: XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, raw: true, defval: '' }),
    }));
  }

  private readTables(
    tables: RawTable[],
    options: PreviewOptions,
  ): { rows: StatementRow[]; mode: ImportMode; table: MfPreview['table']; asOf: string | null } {
    const detected: DetectedTable | null = chooseTable(tables);
    if (!detected) {
      throw new BadRequestException(
        'No holdings or transaction table was found. The file needs a column of scheme names or ISINs.',
      );
    }

    // A mapping the reviewer set is the whole truth: a field they cleared must
    // not quietly fall back to the detected column.
    const mapping: ColumnMapping = options.mapping ? emptyMapping() : { ...emptyMapping(), ...detected.mapping };
    if (options.mapping) {
      for (const field of MF_FIELDS) {
        const col = options.mapping[field];
        mapping[field] =
          typeof col === 'number' && Number.isInteger(col) && col >= 0 && col < detected.headers.length ? col : null;
      }
    }
    const usable = isUsableMapping(mapping);
    const mode = options.mode ?? inferMode({ ...detected, mapping });
    const rows = usable ? rowsFromTable(detected.dataRows, mapping, mode) : [];

    return {
      rows,
      mode,
      asOf: findAsOfDate(tables),
      table: {
        label: detected.label,
        headers: detected.headers,
        sample: detected.dataRows
          .slice(0, MAX_PREVIEW_SAMPLE)
          .map((r) => detected.headers.map((_, i) => String(r[i] ?? ''))),
        mapping,
        recognised: usable,
        fields: MF_FIELDS.map((key) => ({ key, label: FIELD_LABELS[key] })),
      },
    };
  }

  /**
   * Resolves each row to an AMFI plan: by the ISIN printed on it, else by its
   * AMFI code, else by fuzzy-matching its name against the master list (at
   * least 80% similar, plan and option agreeing where the name states them).
   * A name that leaves the plan open ("… Small Cap Fund Growth", no Direct or
   * Regular) is settled by the row's value per unit where that points at one
   * plan's NAV; otherwise the reviewer confirms it.
   */
  private async resolve(
    rows: StatementRow[],
    statementDate: string | null,
  ): Promise<Omit<MfPreviewRow, 'seq' | 'duplicate'>[]> {
    await this.amfi.getMaster();
    const byName = new Map<string, Awaited<ReturnType<AmfiService['matchName']>>>();

    const out: Omit<MfPreviewRow, 'seq' | 'duplicate'>[] = [];
    for (const r of rows) {
      const base = {
        ...r,
        statementIsin: r.isin,
        resolvedName: null as string | null,
        matchScore: null as number | null,
        alternatives: [] as SchemeOption[],
        latestNav: null as number | null,
        category: null as string | null,
      };

      if (r.isin) {
        const scheme = await this.amfi.byIsin(r.isin);
        out.push({
          ...base,
          isin: r.isin,
          resolution: 'isin',
          resolvedName: scheme?.name ?? (r.schemeName || r.isin),
          latestNav: scheme?.nav ?? null,
          category: scheme?.category ?? null,
          notes: scheme
            ? r.notes
            : [...r.notes, 'Not in AMFI’s current NAV list (closed or merged scheme) — it will be valued at cost'],
        });
        continue;
      }

      if (r.amfiCode) {
        const scheme = await this.amfi.byCode(r.amfiCode);
        if (scheme?.isins.length) {
          out.push({
            ...base,
            isin: scheme.isins[0],
            resolution: 'amfi-code',
            resolvedName: scheme.name,
            latestNav: scheme.nav,
            category: scheme.category,
          });
          continue;
        }
      }

      const key = r.schemeName.toLowerCase();
      if (!byName.has(key)) byName.set(key, r.schemeName ? await this.amfi.matchName(r.schemeName) : null);
      const match = byName.get(key);

      if (match && match.scheme.isins.length) {
        const candidates = [match.scheme, ...match.alternatives].filter((s) => s.isins.length);
        const byNav = match.ambiguous ? this.planByValue(r, candidates, statementDate) : null;
        const chosen = byNav?.scheme ?? match.scheme;
        const ambiguous = match.ambiguous && !byNav;
        out.push({
          ...base,
          isin: chosen.isins[0],
          resolution: byNav ? 'nav' : ambiguous ? 'ambiguous' : 'name',
          resolvedName: chosen.name,
          matchScore: match.score,
          latestNav: chosen.nav,
          category: chosen.category,
          alternatives: candidates.map((s) => toOption(s)),
          issues: ambiguous
            ? [...r.issues, 'The statement does not say which plan or option — confirm the scheme']
            : r.issues,
          notes: byNav ? [...r.notes, byNav.note] : r.notes,
          include: r.include && !ambiguous,
        });
        continue;
      }

      out.push({
        ...base,
        isin: null,
        resolution: 'unresolved',
        issues: [
          ...r.issues,
          `No AMFI scheme is ${Math.round(MATCH_THRESHOLD * 100)}% similar to this name — pick the scheme`,
        ],
        include: false,
      });
    }
    return out;
  }

  /**
   * The plan a row's own value per unit points at, when its name left the
   * plan open. It is compared with AMFI's latest NAV, so a statement dated
   * more than ten days from that NAV is left to the reviewer: a year's market
   * move could make the Direct plan's old NAV look like today's Regular one.
   * An undated export (Groww, Kuvera) is taken as current; the note shows the
   * numbers, so the reviewer can still see why the plan was chosen.
   */
  private planByValue(
    r: StatementRow,
    candidates: AmfiScheme[],
    statementDate: string | null,
  ): { scheme: AmfiScheme; note: string } | null {
    if (!r.units || !r.currentValue || r.units <= 0 || r.currentValue <= 0) return null;
    const valuedOn = r.date ?? statementDate;
    const navDate = candidates.find((c) => c.navDate)?.navDate ?? null;
    if (valuedOn && navDate) {
      const days = Math.abs(Date.parse(navDate) - Date.parse(valuedOn)) / 86_400_000;
      if (!(days <= 10)) return null;
    }
    const implied = r.currentValue / r.units;
    const fit = pickPlanByNav(candidates, implied);
    if (!fit) return null;
    const others = candidates
      .filter((c) => c.schemeCode !== fit.scheme.schemeCode && c.nav !== null)
      .map((c) => `${planLabel(c.name)} ${c.nav!.toFixed(2)}`)
      .join(', ');
    return {
      scheme: fit.scheme,
      note:
        `${planLabel(fit.scheme.name)} plan, from the statement's value: ${implied.toFixed(2)} a unit ` +
        `against its NAV of ${fit.scheme.nav!.toFixed(2)}${others ? ` (${others})` : ''}`,
    };
  }

  /** Marks rows a named client's ledger already has, so the preview can grey them. */
  private async flagDuplicates(
    rows: MfPreviewRow[],
    mode: ImportMode,
    clientId: string,
    actor: Actor,
  ): Promise<MfPreviewRow[]> {
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { id: true, ownerId: true },
    });
    assertCanAccessClient(actor, client);

    if (mode === 'holdings') {
      const held = new Set(
        (
          await this.prisma.holding.findMany({
            where: { clientId, quantity: { gt: 0 } },
            select: { ticker: true },
          })
        )
          .map((h) => h.ticker)
          .filter(isMutualFundSymbol),
      );
      return rows.map((r) => (r.isin && held.has(r.isin) ? { ...r, duplicate: 'held', include: false } : r));
    }

    const refs = new Set(
      (
        await this.prisma.transaction.findMany({
          where: { clientId, reference: { startsWith: 'MF-' } },
          select: { reference: true },
        })
      ).map((t) => t.reference),
    );
    return rows.map((r) => {
      if (!r.isin || !r.date || r.units === null || r.amount === null) return r;
      const side = r.side === 'REINVEST' ? 'BUY' : r.side;
      const ref = mfReference(
        rowHash({ isin: r.isin, side, date: r.date, units: r.units, amount: r.amount, folio: r.folio, seq: r.seq }),
      );
      return refs.has(ref) ? { ...r, duplicate: 'imported', include: false } : r;
    });
  }

  async commit(dto: CommitMutualFundsDto, actor: Actor): Promise<BulkImportSummary> {
    const client = await this.prisma.client.findUnique({
      where: { id: dto.clientId },
      select: { id: true, ownerId: true, market: true },
    });
    assertCanAccessClient(actor, client);
    if (client!.market !== 'INDIA') {
      throw new BadRequestException('Mutual funds are held in the India book — choose an Indian client');
    }

    // Booked in date order so a purchase lands before the redemption that
    // draws on it; statement order breaks ties within a day.
    const rows = [...dto.rows].sort(
      (a, b) => a.date.slice(0, 10).localeCompare(b.date.slice(0, 10)) || a.line - b.line,
    );

    const withRefs = rows.map((r) => {
      const side = r.side === 'REINVEST' ? 'BUY' : r.side;
      const day = r.date.slice(0, 10);
      return {
        row: r,
        day,
        ref: mfReference(
          rowHash({ isin: r.isin, side, date: day, units: r.units, amount: r.amount, folio: r.folio, seq: r.seq }),
        ),
      };
    });

    const imported = new Set(
      (
        await this.prisma.transaction.findMany({
          where: { clientId: client!.id, reference: { in: withRefs.map((w) => w.ref) } },
          select: { reference: true },
        })
      ).map((t) => t.reference),
    );

    // Held BEFORE this import. Not added to as rows are booked: one statement
    // lists the same fund once per folio, and every folio's units count.
    const heldBefore = new Set(
      dto.mode === 'holdings'
        ? (
            await this.prisma.holding.findMany({
              where: { clientId: client!.id, quantity: { gt: 0 } },
              select: { ticker: true },
            })
          ).map((h) => h.ticker)
        : [],
    );

    // Rows typed in by hand carry no reference; they are matched on what they
    // share with the statement — day, side, fund and units — padded a day each
    // side for IST-midnight dates (see the contract-note import).
    const days = withRefs.map((w) => Date.parse(`${w.day}T00:00:00Z`));
    const manual = (
      await this.prisma.transaction.findMany({
        where: {
          clientId: client!.id,
          ticker: { in: [...new Set(rows.map((r) => r.isin))] },
          type: { in: ['BUY', 'SELL'] },
          date: {
            gte: new Date(Math.min(...days) - 86_400_000),
            lt: new Date(Math.max(...days) + 2 * 86_400_000),
          },
        },
        select: { ticker: true, type: true, quantity: true, date: true, reference: true },
      })
    ).filter((t) => !t.reference?.startsWith('MF-'));

    const results: BulkImportRowResult[] = [];
    for (const { row, day, ref } of withRefs) {
      const ticker = row.isin;
      const skip = (error: string) => results.push({ row: row.line, ticker, status: 'skipped', error });

      if (imported.has(ref)) {
        skip('Already imported from an earlier statement');
        continue;
      }
      if (dto.mode === 'holdings' && heldBefore.has(ticker)) {
        skip('The client already holds this fund — not doubled');
        continue;
      }
      const side = row.side === 'REINVEST' ? 'BUY' : row.side;
      if (side === 'BUY' || side === 'SELL') {
        const twin = manual.findIndex(
          (m) =>
            m.type === side &&
            m.ticker === ticker &&
            Math.abs((m.quantity ?? 0) - row.units) < 0.0005 &&
            istDay(m.date) === day,
        );
        if (twin >= 0) {
          manual.splice(twin, 1);
          skip('Already on the ledger — entered manually');
          continue;
        }
      }

      try {
        await this.book(row, side, day, ref, client!.id, !!dto.includeCharges, actor);
        imported.add(ref);
        results.push({ row: row.line, ticker, status: 'imported' });
      } catch (error) {
        results.push({ row: row.line, ticker, status: 'failed', error: (error as Error).message });
      }
    }

    const count = (s: BulkImportRowResult['status']) => results.filter((r) => r.status === s).length;
    return {
      total: results.length,
      imported: count('imported'),
      failed: count('failed'),
      skipped: count('skipped'),
      results: results.sort((a, b) => a.row - b.row),
    };
  }

  private async book(
    row: MutualFundRowDto,
    side: 'BUY' | 'SELL' | 'DIVIDEND',
    day: string,
    ref: string,
    clientId: string,
    includeCharges: boolean,
    actor: Actor,
  ): Promise<void> {
    const date = new Date(`${day}T00:00:00.000Z`);

    if (side === 'DIVIDEND' || row.side === 'REINVEST') {
      if (!(row.amount > 0)) throw new Error('No dividend amount');
      // A reinvested dividend is income first: booking only the purchase would
      // count the reinvested amount as new money, understating the return.
      await this.transactions.createDividend(
        {
          clientId,
          ticker: row.isin,
          amount: row.amount,
          date: date.toISOString(),
          description: row.side === 'REINVEST' ? 'IDCW reinvested' : 'IDCW payout',
          reference: row.side === 'REINVEST' ? `${ref}-D` : ref,
        },
        actor,
      );
      if (side === 'DIVIDEND') return;
    }

    if (!(row.units > 0)) throw new Error('No units');
    if (!(row.amount > 0)) throw new Error('No amount');
    const charges = includeCharges ? row.charges ?? 0 : 0;
    await this.holdings.recordTrade(
      {
        clientId,
        market: 'INDIA',
        symbol: row.isin,
        side: side as 'BUY' | 'SELL',
        quantity: row.units,
        amount: side === 'BUY' ? row.amount + charges : Math.max(0, row.amount - charges),
        date,
        reference: ref,
      },
      actor,
    );
  }
}

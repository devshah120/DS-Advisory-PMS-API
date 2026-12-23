import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsPositive,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { IsNotFutureDate } from '../../../common/not-future-date.validator';
import { BOOKABLE_ACTIONS, IMPORT_ACTIONS, IMPORT_REFERENCE, ImportAction } from '../import-rules';

export const MAX_PREVIEW_ROWS = 5000;
export const MAX_COMMIT_ROWS = 100;
const MODES = ['holdings', 'transactions'];
const MARKETS = ['US', 'INDIA'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** One row the browser read off the file. The file itself is never sent. */
export class ImportRowDto {
  @IsString() @MaxLength(24)
  key: string;

  @IsInt() @Min(1)
  line: number;

  @IsIn(IMPORT_ACTIONS)
  action: ImportAction;

  @IsOptional() @IsString() @MaxLength(12)
  isin?: string | null;

  @IsOptional() @IsString() @MaxLength(40)
  symbol?: string | null;

  @IsOptional() @IsString() @MaxLength(300)
  name?: string | null;

  @IsOptional() @IsString() @MaxLength(20)
  amfiCode?: string | null;

  @IsOptional() @IsString() @MaxLength(60)
  folio?: string | null;

  @IsBoolean()
  isFund: boolean;

  @IsOptional() @IsNumber()
  quantity?: number | null;

  @IsOptional() @IsNumber()
  amount?: number | null;

  @IsOptional() @IsNumber()
  ltp?: number | null;

  @IsOptional() @Matches(DAY)
  date?: string | null;

  @IsOptional() @IsString() @MaxLength(120)
  tradeId?: string | null;

  @IsString() @MaxLength(8)
  currency: string;

  @IsOptional() @IsNumber()
  fxRate?: number | null;

  @IsOptional() @IsString() @MaxLength(120)
  account?: string | null;

  @IsBoolean()
  needsCheck: boolean;
}

export class PreviewImportDto {
  @IsIn(MODES)
  mode: 'holdings' | 'transactions';

  @IsIn(MARKETS)
  market: 'US' | 'INDIA';

  /** The one client the file belongs to, when it has no account column. */
  @IsOptional() @IsString()
  clientId?: string | null;

  /** Account text in the file to the client the user picked for it. */
  @IsObject()
  accountMap: Record<string, string>;

  /** A security's key (see securityKey) to the symbol the user typed for it. */
  @IsObject()
  symbolOverrides: Record<string, string>;

  /** In booking order: oldest first. */
  @IsArray()
  @ArrayNotEmpty({ message: 'The file has no rows to import' })
  @ArrayMaxSize(MAX_PREVIEW_ROWS, { message: `A file can hold at most ${MAX_PREVIEW_ROWS} rows. Split the date range and upload it in parts.` })
  @ValidateNested({ each: true })
  @Type(() => ImportRowDto)
  rows: ImportRowDto[];
}

/** One row the user confirmed in the preview. */
export class CommitRowDto {
  @IsString() @MaxLength(24)
  key: string;

  @IsInt() @Min(0)
  line: number;

  @IsString() @IsNotEmpty()
  clientId: string;

  @IsIn([...BOOKABLE_ACTIONS])
  action: ImportAction;

  /** Empty only for an account-level fee. */
  @IsOptional() @IsString() @MaxLength(32)
  symbol?: string | null;

  @IsOptional() @IsString() @MaxLength(12)
  isin?: string | null;

  @IsOptional() @IsNumber() @IsPositive()
  quantity?: number | null;

  @IsOptional() @IsNumber() @Min(0)
  amount?: number | null;

  @IsDateString()
  @IsNotFutureDate()
  date: string;

  @IsString() @MaxLength(8)
  currency: string;

  @IsOptional() @IsNumber()
  fxRateToUsd?: number | null;

  /** From the preview. A holdings row has none; the server derives it. */
  @IsOptional() @Matches(IMPORT_REFERENCE)
  reference?: string | null;

  @IsOptional() @IsString() @MaxLength(300)
  note?: string | null;

  /** The user ticked a row the preview had flagged and left unticked. */
  @IsBoolean()
  confirmed: boolean;
}

/**
 * One request of a confirmed import. A large file is sent in several, oldest
 * rows first: the first opens the batch and the last closes it.
 */
export class CommitImportDto {
  @IsOptional() @IsString()
  batchId?: string;

  @IsIn(MODES)
  mode: 'holdings' | 'transactions';

  @IsIn(MARKETS)
  market: 'US' | 'INDIA';

  @IsString() @MaxLength(260)
  fileName: string;

  @IsOptional() @IsString() @MaxLength(80)
  presetName?: string | null;

  /** The statement date of a holdings file, YYYY-MM-DD. */
  @IsOptional() @IsISO8601()
  asOf?: string | null;

  /** When the preview was made. Trades booked by someone else since then are checked for again. */
  @IsISO8601()
  previewedAt: string;

  @IsBoolean()
  final: boolean;

  @IsArray()
  @ArrayMaxSize(MAX_COMMIT_ROWS)
  @ValidateNested({ each: true })
  @Type(() => CommitRowDto)
  rows: CommitRowDto[];
}

export class ImportHistoryQueryDto {
  @IsIn(MARKETS)
  market: 'US' | 'INDIA';

  /** Comma-separated. */
  @IsOptional() @IsString()
  clientIds?: string;

  @IsOptional() @IsIn(['open', 'completed', 'rolled_back'])
  status?: string;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page?: number;
}

export class SavePresetDto {
  @IsString() @IsNotEmpty({ message: 'Give the preset a name' }) @MaxLength(80)
  name: string;

  @IsString() @IsNotEmpty() @MaxLength(6000)
  headerFingerprint: string;

  @IsIn(MODES)
  uploadMode: string;

  @IsInt() @Min(0)
  headerRowIndex: number;

  @IsOptional() @IsString() @MaxLength(260)
  sheetName?: string | null;

  @IsObject()
  columnMapJson: Record<string, unknown>;

  @IsArray() @ArrayMaxSize(40) @IsObject({ each: true })
  multiFeeColumnsJson: Record<string, unknown>[];

  @IsObject()
  actionMapJson: Record<string, unknown>;

  @IsObject()
  currencyMapJson: Record<string, unknown>;

  @IsObject()
  optionsJson: Record<string, unknown>;

  @IsString() @MaxLength(20)
  dateFormat: string;

  @IsString() @MaxLength(8)
  defaultCurrency: string;
}

export class RenamePresetDto {
  @IsString() @IsNotEmpty({ message: 'Give the preset a name' }) @MaxLength(80)
  name: string;
}

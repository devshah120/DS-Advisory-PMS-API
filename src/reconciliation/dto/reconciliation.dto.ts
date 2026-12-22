import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { IsNotFutureDate } from '../../common/not-future-date.validator';

/** A demat statement or broker export is a few hundred rows at most. */
const MAX_KEYS = 1000;

/**
 * What the browser read off the uploaded statement, sent so the server can
 * line its identifiers up with the book. The file itself never leaves the
 * browser. Only the ISINs and tickers travel.
 */
export class ReconciliationContextDto {
  /** YYYY-MM-DD, the close the Orbit360 book is replayed to. */
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date: string;

  @IsArray()
  @ArrayMaxSize(MAX_KEYS)
  @IsString({ each: true })
  @MaxLength(16, { each: true })
  isins: string[];

  /** Normalised tickers (suffixes stripped) for rows the server should quote. */
  @IsArray()
  @ArrayMaxSize(MAX_KEYS)
  @IsString({ each: true })
  @MaxLength(32, { each: true })
  symbols: string[];
}

/** A missing BUY or SELL, booked through the same path as Add Position. */
export class ReconciliationTradeDto {
  @IsIn(['BUY', 'SELL'])
  side: 'BUY' | 'SELL';

  @IsString()
  @MaxLength(32)
  symbol: string;

  @IsNumber()
  @IsPositive()
  quantity: number;

  /** Total consideration: what was paid, or for a SELL what was received. */
  @IsNumber()
  @IsPositive()
  amount: number;

  @IsDateString()
  @IsNotFutureDate()
  date: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  reference?: string;
}

/** Shares received at no cost (bonus, allotment), booked as a BONUS row. */
export class ReconciliationAdjustmentDto {
  @IsString()
  @MaxLength(32)
  symbol: string;

  @IsNumber()
  @IsPositive()
  quantity: number;

  @IsDateString()
  @IsNotFutureDate()
  date: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  reference?: string;
}

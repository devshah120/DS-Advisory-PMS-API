import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { IsNotFutureDate } from '../../../common/not-future-date.validator';

/**
 * One reviewed row from a mutual fund preview.
 *
 * It comes back from the browser rather than being re-read from the file,
 * because the review is where the user fixes what the statement could not
 * say — the scheme a name did not resolve to, the plan an ambiguous name meant,
 * the as-of date of a snapshot with none — and those corrections are what land.
 */
export class MutualFundRowDto {
  /** Line in the statement, echoed back on the result. */
  @IsInt()
  @Min(1)
  line: number;

  @IsIn(['BUY', 'SELL', 'DIVIDEND', 'REINVEST'])
  side: 'BUY' | 'SELL' | 'DIVIDEND' | 'REINVEST';

  @Matches(/^INF[A-Z0-9]{9}$/, { message: 'A mutual fund ISIN (INF…) is required' })
  isin: string;

  @IsDateString({}, { message: 'A valid date is required' })
  @IsNotFutureDate()
  date: string;

  /** Units. Zero only on a dividend payout. */
  @IsNumber()
  @Min(0)
  units: number;

  /** Amount: what was paid, received, or the invested cost of a snapshot line. */
  @IsNumber()
  @Min(0)
  amount: number;

  @IsNumber()
  @Min(0)
  @IsOptional()
  charges?: number;

  @IsString()
  @IsOptional()
  @MaxLength(40)
  folio?: string | null;

  /** Occurrence of an identical row within the statement (see rowHash). */
  @IsInt()
  @Min(0)
  @IsOptional()
  seq?: number;
}

export class CommitMutualFundsDto {
  @IsString()
  @IsNotEmpty({ message: 'Choose the client this statement belongs to' })
  clientId: string;

  /**
   * transactions: book each row on its own date. holdings: a snapshot — each
   * line opens a position on the as-of date, and a fund the client already
   * holds is left alone rather than doubled.
   */
  @IsIn(['transactions', 'holdings'])
  mode: 'transactions' | 'holdings';

  /** Fold stamp duty into purchases and STT out of redemptions. */
  @IsBoolean()
  @IsOptional()
  includeCharges?: boolean;

  @IsArray()
  @ArrayNotEmpty({ message: 'Select at least one row to import' })
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => MutualFundRowDto)
  rows: MutualFundRowDto[];
}

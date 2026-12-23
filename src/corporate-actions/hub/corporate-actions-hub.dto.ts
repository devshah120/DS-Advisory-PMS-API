import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsDateString, IsIn, IsNumber, IsObject, IsOptional, IsPositive, IsString, IsUrl, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MESSAGE = { message: '$property must be a date, YYYY-MM-DD' };

export const MANUAL_TYPES = ['STOCK_SPLIT', 'BONUS_ISSUE', 'STOCK_DIVIDEND', 'DIVIDEND', 'SPECIAL_DIVIDEND', 'RETURN_OF_CAPITAL', 'DEMERGER', 'MERGER', 'TICKER_CHANGE', 'RIGHTS_ISSUE', 'BUYBACK'] as const;
export type ManualType = (typeof MANUAL_TYPES)[number];

export class SyncDto {
  @IsIn(['ALL', 'US', 'GLOBAL'])
  scope!: 'ALL' | 'US' | 'GLOBAL';
}

export class SyncTickerDto {
  @IsString() @MinLength(1) @MaxLength(20)
  symbol!: string;
}

export class CsvDto {
  @IsString() @MaxLength(200)
  fileName!: string;

  @IsString() @MinLength(1)
  text!: string;
}

/** The terms that only some kinds of action have. */
export class TermsDto {
  /** Demerger: new shares received per share held, and the percent of cost that moves to them. */
  @IsOptional() @IsNumber() @IsPositive()
  entitlementRatio?: number;

  @IsOptional() @IsNumber() @Min(0) @Max(100)
  resultingCostPct?: number;

  /** Merger: new shares and cash per share held, and the percent of cost the cash covers. */
  @IsOptional() @IsNumber() @Min(0)
  exchangeRatio?: number;

  @IsOptional() @IsNumber() @Min(0)
  cashPerShare?: number;

  @IsOptional() @IsNumber() @Min(0) @Max(100)
  cashCostPct?: number;

  /** Rights: shares offered per share held, and the price of each. */
  @IsOptional() @IsNumber() @IsPositive()
  subscriptionRatio?: number;

  @IsOptional() @IsNumber() @Min(0)
  subscriptionPrice?: number;
}

/** A reviewer's corrections. Null clears a date. */
export class EditsDto {
  @IsOptional() @Matches(DAY, DAY_MESSAGE)
  exDate?: string;

  @IsOptional() @Matches(DAY, DAY_MESSAGE)
  recordDate?: string | null;

  @IsOptional() @Matches(DAY, DAY_MESSAGE)
  paymentDate?: string | null;

  @IsOptional() @IsNumber() @IsPositive()
  oldRatio?: number;

  @IsOptional() @IsNumber() @IsPositive()
  newRatio?: number;

  @IsOptional() @IsNumber() @Min(0)
  cashAmount?: number;

  @IsOptional() @IsString() @MaxLength(3)
  currency?: string;

  @IsOptional() @IsString() @MaxLength(20)
  newSymbol?: string;

  @IsOptional() @IsString() @MaxLength(200)
  newCompany?: string | null;

  @IsOptional() @ValidateNested() @Type(() => TermsDto)
  details?: TermsDto;
}

export class ManualEventDto extends EditsDto {
  @IsIn(MANUAL_TYPES)
  actionType!: ManualType;

  @IsIn(['INDIA', 'US'])
  market!: 'INDIA' | 'US';

  @IsString() @MinLength(1) @MaxLength(20)
  symbol!: string;

  @IsOptional() @IsString() @MaxLength(200)
  company?: string;

  /** Where the figures were read. */
  @IsIn(['COMPANY_IR', 'REGULATORY_FILING', 'EXCHANGE', 'UNVERIFIED'])
  tier!: 'COMPANY_IR' | 'REGULATORY_FILING' | 'EXCHANGE' | 'UNVERIFIED';

  @IsOptional() @IsUrl({ protocols: ['http', 'https'], require_protocol: true }) @MaxLength(500)
  sourceUrl?: string;

  /** The filing alert this was made from. */
  @IsOptional() @IsString() @MaxLength(40)
  filingId?: string;
}

export class ApproveDto {
  @IsOptional() @ValidateNested() @Type(() => EditsDto)
  edits?: EditsDto;
}

export class ApplyDto extends ApproveDto {
  @IsOptional() @IsArray() @ArrayNotEmpty() @ArrayMaxSize(1000) @IsString({ each: true })
  clientIds?: string[];

  /** Percent of tax withheld, by client id. */
  @IsOptional() @IsObject()
  withholdingPct?: Record<string, number>;

  /** Shares taken up or accepted, by client id. */
  @IsOptional() @IsObject()
  elections?: Record<string, number>;
}

export class RejectDto {
  @IsOptional() @IsString() @MaxLength(1000)
  reason?: string;
}

export class UndoDto {
  @IsOptional() @IsArray() @ArrayNotEmpty() @ArrayMaxSize(1000) @IsString({ each: true })
  clientIds?: string[];
}

export class ImportCheckDto {
  @IsArray() @ArrayMaxSize(2000) @IsString({ each: true })
  symbols!: string[];

  /** The holdings file's statement date. */
  @IsOptional() @IsDateString()
  asOf?: string | null;
}

export class CatchUpDto {
  @IsString()
  clientId!: string;

  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(200) @IsString({ each: true })
  actionIds!: string[];
}

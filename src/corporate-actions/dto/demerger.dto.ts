import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/**
 * The Event Center's demerger form. Tickers may be typed bare ('HEG'): the
 * service appends the book's exchange suffix, the same way every other symbol
 * entry in the app does, so 'HEG' in the Indian book is 'HEG.NS'.
 *
 * Cost percentages are validated to total 100 by the engine's validator, not
 * here, so the rule lives in one place for manual and seeded actions alike.
 */
export class DemergerDto {
  @IsIn(['INDIA', 'US'])
  market!: 'INDIA' | 'US';

  @IsString()
  @MinLength(1)
  @MaxLength(20)
  parentTicker!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  parentCompany?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  renamedParentTicker?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  renamedParentCompany?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(20)
  resultingTicker!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  resultingCompany?: string;

  @IsDateString()
  recordDate!: string;

  @IsOptional()
  @IsDateString()
  listingDate?: string;

  @IsNumber()
  @IsPositive()
  entitlementRatio!: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  parentCostPct!: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  resultingCostPct!: number;

  /**
   * Cash the scheme's trustee paid per fractional resulting share. Enter it
   * once paid (an amendment then books each client's fraction as a sale).
   */
  @IsOptional()
  @IsNumber()
  @Min(0)
  fractionCashPerShare?: number;

  @IsOptional()
  @IsDateString()
  fractionPaymentDate?: string;

  /** Where the terms came from — the scheme document or exchange circular. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  sourceUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class ExecuteDemergerDto extends DemergerDto {
  /** False stores and validates the action without booking it. Default true. */
  @IsOptional()
  @IsBoolean()
  execute?: boolean;
}

export class RollbackDemergerDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

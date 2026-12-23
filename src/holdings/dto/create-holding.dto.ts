import { IsString, IsNumber, IsOptional, IsDateString, IsPositive, Matches, MaxLength } from 'class-validator';

export class CreateHoldingDto {
  @IsString()
  clientId: string;

  @IsString()
  ticker: string;

  @IsString()
  company: string;

  // Classification is resolved from the ticker lookup, which returns blanks for
  // instruments Yahoo does not classify (ETFs, indices, funds).
  @IsString()
  @IsOptional()
  sector?: string;

  @IsString()
  @IsOptional()
  industry?: string;

  @IsString()
  @IsOptional()
  country?: string;

  @IsString()
  @IsOptional()
  theme?: string;

  @IsString()
  @IsOptional()
  exchange?: string;

  @IsNumber()
  quantity: number;

  @IsNumber()
  averageCost: number;

  @IsNumber()
  currentPrice: number;

  // When the trade actually happened. XIRR weights every flow by its date, so a
  // back-dated trade booked as "now" would misprice the return — the caller
  // passes the real trade date and only a same-day trade defaults to now.
  @IsDateString()
  @IsOptional()
  date?: string;

  // What the trade actually cost (or realised, on a sell). Defaults to
  // quantity x averageCost, which is the same number whenever the caller
  // derived averageCost from an amount in the first place.
  @IsNumber()
  @IsOptional()
  amountInvested?: number;

  // A trade in a currency other than the client's book. All three travel
  // together, and `amountInvested`/`averageCost` are then calculated from them
  // (holdings/native-trade.ts). `currentPrice` is in the book's currency always.
  @IsOptional()
  @Matches(/^[A-Z]{3}$/, { message: 'tradeCurrency must be a three-letter currency code' })
  tradeCurrency?: string;

  @IsOptional()
  @IsNumber()
  @IsPositive()
  amountNative?: number;

  // Book currency per ONE unit of tradeCurrency, on the trade date.
  @IsOptional()
  @IsNumber()
  @IsPositive()
  fxRateToBase?: number;

  // Stamped on the ledger row. A contract-note import sets it to the trade's
  // identity in the statement so the same statement can't be booked twice.
  @IsString()
  @IsOptional()
  @MaxLength(120)
  reference?: string;

  // Accepted for backwards compatibility but ignored: marketValue and
  // unrealizedPnL are always derived server-side from quantity, averageCost
  // and currentPrice so they cannot drift from the stored position.
  @IsNumber()
  @IsOptional()
  marketValue?: number;

  @IsNumber()
  @IsOptional()
  targetWeight?: number;

  @IsString()
  @IsOptional()
  investmentThesis?: string;

  @IsString()
  @IsOptional()
  notes?: string;
}

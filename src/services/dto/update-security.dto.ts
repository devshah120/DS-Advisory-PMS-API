import { IsIn, IsNumber, IsOptional, IsString, MaxLength, Min, ValidateIf } from 'class-validator';
import { ASSET_CATEGORIES, INSTRUMENT_TYPES, PRICING_MODES } from '../../common/security-master';

/**
 * One save from the Edit Security dialog. Every field is the whole intended
 * value, not a patch: the dialog always sends its full form, and the save marks
 * the record as a person's (isManualOverride) so automated syncs leave it be.
 *
 * `sector` is free text here, unlike the classify dropdown's closed list: the
 * dialog's "Custom…" option needs it. The service snaps it onto the vocabulary
 * (and onto custom sectors already in use) so a retyped spelling cannot open a
 * second wedge.
 */
export class UpdateSecurityDto {
  @IsString()
  @MaxLength(120)
  company: string;

  @IsIn(ASSET_CATEGORIES as unknown as string[])
  assetCategory: string;

  @IsString()
  @MaxLength(40)
  sector: string;

  /** Empty or absent: band it from the live market cap. */
  @IsOptional()
  @ValidateIf((_, v) => v !== '' && v !== null)
  @IsIn(INSTRUMENT_TYPES as unknown as string[])
  instrumentType?: string | null;

  @IsIn(PRICING_MODES as unknown as string[])
  pricingMode: string;

  /** Required for MANUAL_PRICE. Zero is allowed: a delisted, worthless line. */
  @ValidateIf((o) => o.pricingMode === 'MANUAL_PRICE')
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  manualPrice?: number | null;
}

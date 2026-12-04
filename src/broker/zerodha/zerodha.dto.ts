import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsBoolean, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class SaveConnectionDto {
  @IsString()
  @Matches(/^\s*[A-Za-z]{1,3}[A-Za-z0-9]{3,7}\s*$/, { message: 'Enter the Zerodha client ID, such as AB1234' })
  zerodhaUserId: string;

  @IsString()
  @Matches(/^\s*[A-Za-z0-9]{6,64}\s*$/, { message: 'Enter the API key from the Kite app' })
  apiKey: string;

  /** Left out to keep the stored one. */
  @IsOptional()
  @IsString()
  @Matches(/^\s*[A-Za-z0-9]{6,128}\s*$/, { message: 'Enter the API secret from the Kite app' })
  apiSecret?: string;
}

export class AutoBookDto {
  @IsBoolean()
  autoBook: boolean;
}

export class TradeKeysDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  keys: string[];
}

export class IgnoreTradesDto extends TradeKeysDto {
  @IsBoolean()
  ignored: boolean;
}

export class SetSymbolDto {
  @IsString()
  @MaxLength(80)
  key: string;

  @IsString()
  @Matches(/^\s*[A-Za-z0-9&-]{1,20}(\.(NS|BO|ns|bo))?\s*$/, { message: 'Enter an NSE or BSE symbol, such as RELIANCE.NS' })
  symbol: string;
}

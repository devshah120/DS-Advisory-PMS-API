import { Injectable } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';

/** The Hub's settings, typed. A missing key is undefined and switches its source off. */
@Injectable()
export class SyncConfig {
  readonly massiveKey: string | undefined;
  readonly eodhdKey: string | undefined;
  readonly alphaVantageKey: string | undefined;
  readonly secUserAgent: string | undefined;
  readonly enabled: boolean;
  readonly massivePerMinute: number;
  readonly eodhdDailyCap: number;
  readonly alphaVantageDailyCap: number;

  constructor(config: ConfigService) {
    const read = <T>(key: string) => config.get(key) as unknown as T;
    this.massiveKey = read('massiveApiKey');
    this.eodhdKey = read('eodhdApiKey');
    this.alphaVantageKey = read('alphaVantageApiKey');
    this.secUserAgent = read('secEdgarUserAgent');
    this.enabled = read('corpActionSyncEnabled');
    this.massivePerMinute = read('corpActionMassiveRpm');
    this.eodhdDailyCap = read('corpActionEodhdDailyCap');
    this.alphaVantageDailyCap = read('corpActionAlphaVantageDailyCap');
  }
}

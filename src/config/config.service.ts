import { Injectable } from '@nestjs/common';
import * as dotenv from 'dotenv';

dotenv.config();

/** A whole number above zero, or the default for anything else. */
function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

@Injectable()
export class ConfigService {
  private envConfig: Record<string, any> = {
    port: process.env.PORT || 3001,
    nodeEnv: process.env.NODE_ENV || 'development',
    databaseUrl: process.env.DATABASE_URL,
    jwtSecret: process.env.JWT_SECRET,
    jwtExpiration: process.env.JWT_EXPIRATION || '3600',
    corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:3000',
    smtpHost: process.env.SMTP_HOST,
    smtpPort: process.env.SMTP_PORT || '587',
    smtpUser: process.env.SMTP_USER,
    smtpPass: process.env.SMTP_PASS,
    smtpFromName: process.env.SMTP_FROM_NAME || 'DS Advisory',
    smtpFromEmail: process.env.SMTP_FROM_EMAIL,

    // Automated Client Review Pack — AI commentary. `commentaryProvider`
    // defaults to "fallback" so a checkout with no Gemini key still generates
    // usable (deterministic) commentary; see TemplateCommentaryProvider.
    geminiApiKey: process.env.GEMINI_API_KEY,
    geminiModel: process.env.GEMINI_MODEL || 'gemini-2.0-flash',
    commentaryProvider: process.env.COMMENTARY_PROVIDER || 'fallback',
    commentaryEnabled: process.env.COMMENTARY_ENABLED !== 'false',
    // Free key from fred.stlouisfed.org. Adds the federal funds rate to the
    // review pack's market commentary; without it that figure is left out.
    fredApiKey: process.env.FRED_API_KEY?.trim() || undefined,

    // Corporate Actions Hub. Every one is optional: a connector with no key is
    // skipped, and nothing here can stop the server from starting.
    massiveApiKey: process.env.MASSIVE_API_KEY?.trim() || undefined,
    eodhdApiKey: process.env.EODHD_API_KEY?.trim() || undefined,
    alphaVantageApiKey: process.env.ALPHAVANTAGE_API_KEY?.trim() || undefined,
    // SEC answers 403 without a contact in the User-Agent. SEC_USER_AGENT is
    // the older name, used by the CUSIP lookup.
    secEdgarUserAgent: process.env.SEC_EDGAR_USER_AGENT?.trim() || process.env.SEC_USER_AGENT?.trim() || undefined,
    corpActionSyncEnabled: process.env.CORP_ACTION_SYNC_ENABLED?.trim().toLowerCase() !== 'false',
    corpActionMassiveRpm: positiveInt(process.env.CORP_ACTION_MASSIVE_RPM, 4),
    corpActionEodhdDailyCap: positiveInt(process.env.CORP_ACTION_EODHD_DAILY_CAP, 18),
    corpActionAlphaVantageDailyCap: positiveInt(process.env.CORP_ACTION_ALPHAVANTAGE_DAILY_CAP, 20),
  };

  get(key: string): string {
    return this.envConfig[key];
  }

  getAll(): Record<string, any> {
    return this.envConfig;
  }
}

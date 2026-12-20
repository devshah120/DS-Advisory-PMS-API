/**
 * One-time backfill for the security master (2026-12-20 spec):
 *
 *   1. Renames the retired sector 'Fixed Income & Cash' to 'Fixed Income / Debt'
 *      on profiles and holding rows (TLT, VGLT, VGSH).
 *   2. Gives bond and gold/silver funds their Cap/Type ('Bond ETF',
 *      'Commodity ETF') and asset class where none is set.
 *   3. Runs OpenFIGI over every CUSIP/ISIN holding missing a name or sector
 *      (949764B94, 247918105, 02315M107).
 *   4. Runs the sector classifier over what is still unmapped (GLLD, now that
 *      ETNs count as funds).
 *
 *   npm run backfill:security-master            dry run: what would change
 *   npm run backfill:security-master -- --apply write it
 *
 * Manual overrides (Edit Security dialog) are never touched. The local .env
 * points at the production database, so --apply writes to production — deploy
 * the API first (the old build reads the new fields harmlessly, but only the
 * new one honours them).
 */
import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { SecurityMasterModule } from '../../services/security-master.module';
import { SecurityMasterService } from '../../services/securityMasterService';
import { SectorClassifierService } from '../../services/sectorClassifierService';
import { PrismaService } from '../../common/prisma/prisma.service';
import { assetCategoryForSector, fundInstrumentType } from '../../common/security-master';
import { looksLikeFund } from '../../services/sectorClassifierService';

const RETIRED = 'Fixed Income & Cash';
const REPLACEMENT = 'Fixed Income / Debt';

async function main() {
  const apply = process.argv.includes('--apply');
  const app = await NestFactory.createApplicationContext(SecurityMasterModule, { logger: ['error', 'warn'] });
  const prisma = app.get(PrismaService);
  try {
    console.log(`\n${apply ? 'APPLYING' : 'Dry run'} — security master backfill\n`);

    // 1. The sector rename.
    const renamedProfiles = await prisma.instrumentProfile.findMany({ where: { sector: RETIRED }, select: { symbol: true } });
    const renamedHoldings = await prisma.holding.count({ where: { sector: RETIRED } });
    console.log(`1. '${RETIRED}' -> '${REPLACEMENT}': ${renamedProfiles.length} profile(s) [${renamedProfiles.map((p) => p.symbol).join(', ')}], ${renamedHoldings} holding row(s)`);
    if (apply) {
      await prisma.instrumentProfile.updateMany({ where: { sector: RETIRED }, data: { sector: REPLACEMENT } });
      await prisma.holding.updateMany({ where: { sector: RETIRED }, data: { sector: REPLACEMENT } });
    }

    // 2. Cap/Type and asset class for the bond and gold funds already filed.
    const funds = await prisma.instrumentProfile.findMany({
      where: { sector: { in: [REPLACEMENT, RETIRED, 'Precious Metals'] } },
      select: { symbol: true, company: true, sector: true, instrumentType: true, assetCategory: true, isManualOverride: true },
    });
    console.log('\n2. Fund Cap/Type:');
    for (const f of funds) {
      if (f.isManualOverride) continue;
      const sector = f.sector === RETIRED ? REPLACEMENT : f.sector;
      if (!looksLikeFund({ symbol: f.symbol, name: f.company })) continue;
      const instrumentType = f.instrumentType ?? fundInstrumentType(sector);
      const assetCategory = f.assetCategory ?? assetCategoryForSector(sector);
      if (instrumentType === f.instrumentType && assetCategory === f.assetCategory) continue;
      console.log(`  ${f.symbol.padEnd(16)} ${sector.padEnd(22)} -> ${String(instrumentType).padEnd(14)} ${assetCategory}`);
      if (apply) {
        await prisma.instrumentProfile.update({ where: { symbol: f.symbol }, data: { instrumentType, assetCategory } });
      }
    }

    // 3. OpenFIGI over the identifiers.
    const figi = await app.get(SecurityMasterService).resolveIdentifiers({ dryRun: !apply, force: true });
    console.log(`\n3. OpenFIGI: ${figi.examined} identifier(s) asked`);
    for (const r of figi.resolved) {
      console.log(`  ${r.symbol.padEnd(16)} ${r.name.padEnd(40)} ${String(r.sector).padEnd(22)} ${String(r.instrumentType).padEnd(22)} ${r.assetCategory}`);
    }
    for (const s of figi.unresolved) console.log(`  ${s.padEnd(16)} no OpenFIGI answer — set it in the Edit Security dialog`);

    // 4. The classifier over what remains.
    const cls = await app.get(SectorClassifierService).reclassifyUnmapped({ dryRun: !apply });
    console.log(`\n4. Sector classifier: ${cls.examined} unmapped symbol(s) examined`);
    for (const c of cls.classified) console.log(`  ${c.symbol.padEnd(16)} ${c.from.padEnd(15)} -> ${c.to.padEnd(22)} [${c.source}]`);
    for (const u of cls.unresolved) console.log(`  ${u.symbol.padEnd(16)} still unmapped  ${u.company}`);

    console.log(apply ? '\nDone.' : '\nNothing written. Re-run with -- --apply to write.');
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

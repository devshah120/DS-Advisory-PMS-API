import { attributeCurrency, consolidatedMembers, ConsolidatedAccount, FactorAt } from './currency-attribution';
import { conversionFactor } from '../fx/fx-convert';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/** Rupees per dollar by day; on-or-before lookup like the real series. */
function ratesTo(base: 'INR' | 'USD', table: Record<string, number>): FactorAt {
  const days = Object.keys(table).sort();
  return (currency, date) => {
    const iso = date.toISOString().slice(0, 10);
    const day = [...days].reverse().find((x) => x <= iso)!;
    return conversionFactor(currency, base, table[day]);
  };
}

const FROM = d('2026-03-31');
const TO = d('2027-03-31');

describe('attributeCurrency', () => {
  it('splits a US account viewed in rupees into asset return and FX effect', () => {
    // $100 grows to $110 (+10% in dollars) while the dollar goes 80 → 88 (+10%).
    // In rupees: ₹8,000 → ₹9,680 = +21%. Asset +10%, FX effect +11 points.
    const us: ConsolidatedAccount = {
      client: { id: 'u', name: 'US account' },
      currency: 'USD',
      openingValue: 100,
      closingValue: 110,
      flows: [],
    };
    const r = attributeCurrency([us], [], ratesTo('INR', { '2026-03-31': 80, '2027-03-31': 88 }), FROM, TO);

    expect(r.openingValue).toBeCloseTo(8_000, 6);
    expect(r.closingValue).toBeCloseTo(9_680, 6);
    expect(r.total.returnPct).toBeCloseTo(0.21, 6);
    expect(r.asset.returnPct).toBeCloseTo(0.1, 6);
    expect(r.fxEffectPct).toBeCloseTo(0.11, 6);

    // Money: ₹1,680 gained, of which $10 × 88 = ₹880 from the stocks and
    // $100 × (88 − 80) = ₹800 from the currency.
    expect(r.gain).toBeCloseTo(1_680, 6);
    expect(r.assetGain).toBeCloseTo(880, 6);
    expect(r.fxGain).toBeCloseTo(800, 6);
  });

  it('reports no FX effect when every account is already in the base currency', () => {
    const india: ConsolidatedAccount = {
      client: { id: 'i', name: 'India account' },
      currency: 'INR',
      openingValue: 1_000_000,
      closingValue: 1_120_000,
      flows: [{ date: d('2026-09-30'), amount: -100_000 }],
    };
    const r = attributeCurrency([india], [], ratesTo('INR', { '2026-03-31': 80, '2027-03-31': 95 }), FROM, TO);

    expect(r.total.returnPct).not.toBeNull();
    expect(r.asset.returnPct).toBeCloseTo(r.total.returnPct!, 12);
    expect(r.fxEffectPct).toBeCloseTo(0, 12);
    expect(r.fxGain).toBeCloseTo(0, 6);
    expect(r.gain).toBeCloseTo(20_000, 6);
  });

  it('converts each flow at the rate on its own day', () => {
    // Opens empty; $1,000 invested on a day the rate is 82, worth $1,000 at the
    // close when the rate is 90. The assets earned nothing; the whole rupee
    // gain is currency: $1,000 × (90 − 82) = ₹8,000.
    const us: ConsolidatedAccount = {
      client: { id: 'u', name: 'US account' },
      currency: 'USD',
      openingValue: 0,
      closingValue: 1_000,
      flows: [{ date: d('2026-06-30'), amount: -1_000 }],
    };
    const r = attributeCurrency(
      [us],
      [],
      ratesTo('INR', { '2026-03-31': 80, '2026-06-30': 82, '2027-03-31': 90 }),
      FROM,
      TO,
    );

    expect(r.netFlows).toBeCloseTo(82_000, 6);
    expect(r.closingValue).toBeCloseTo(90_000, 6);
    expect(r.assetGain).toBeCloseTo(0, 6);
    expect(r.fxGain).toBeCloseTo(8_000, 6);
    expect(r.asset.returnPct).toBeCloseTo(0, 9);
    expect(r.total.returnPct!).toBeGreaterThan(0);
  });

  it('consolidates two books into one household XIRR and keeps each in its own currency', () => {
    const accounts: ConsolidatedAccount[] = [
      { client: { id: 'i', name: 'India' }, currency: 'INR', openingValue: 800_000, closingValue: 880_000, flows: [] },
      { client: { id: 'u', name: 'US' }, currency: 'USD', openingValue: 10_000, closingValue: 10_000, flows: [] },
    ];
    // Base USD: the rupee falls 80 → 100 per dollar.
    const factor = ratesTo('USD', { '2026-03-31': 80, '2027-03-31': 100 });
    const r = attributeCurrency(accounts, [], factor, FROM, TO);

    // Opening $10,000 + $10,000; closing $8,800 + $10,000.
    expect(r.openingValue).toBeCloseTo(20_000, 6);
    expect(r.closingValue).toBeCloseTo(18_800, 6);
    expect(r.total.returnPct).toBeCloseTo(-0.06, 6);
    // At the closing rate: opening $8,000 + $10,000, closing $8,800 + $10,000 → +4.44%.
    expect(r.asset.returnPct).toBeCloseTo(800 / 18_000, 6);

    const members = consolidatedMembers(accounts, r.spot, [], FROM, TO, r.closingValue);
    const india = members.find((m) => m.clientId === 'i')!;
    expect(india.currency).toBe('INR');
    expect(india.local.returnPct).toBeCloseTo(0.1, 6); // its own sheet: +10% in rupees
    expect(india.returnPct).toBeCloseTo(-0.12, 6); // in dollars: $10,000 → $8,800
    // Member gains in the base currency still sum to the household's.
    expect(members.reduce((s, m) => s + m.gain, 0)).toBeCloseTo(r.gain, 6);
  });

  it('books a late entrant at the closing rate, so its arrival is not an FX gain', () => {
    const accounts: ConsolidatedAccount[] = [
      { client: { id: 'u', name: 'US' }, currency: 'USD', openingValue: 0, closingValue: 1_000, flows: [] },
    ];
    const r = attributeCurrency(
      accounts,
      [{ clientId: 'u', clientName: 'US', entryDate: d('2026-10-01') }],
      ratesTo('INR', { '2026-03-31': 80, '2027-03-31': 90 }),
      FROM,
      TO,
    );
    expect(r.gain).toBeCloseTo(0, 6);
    expect(r.fxGain).toBeCloseTo(0, 6);
  });
});

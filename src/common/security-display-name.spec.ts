import { cleanSecurityName, securityDisplayName } from './security-display-name';

describe('cleanSecurityName', () => {
  it.each([
    ['Nucor Corporation', 'Nucor'],
    ['Arista Networks, Inc.', 'Arista Networks'],
    ['Abercrombie & Fitch Company', 'Abercrombie & Fitch'],
    ['Caterpillar, Inc.', 'Caterpillar'],
    ['L3Harris Technologies, Inc.', 'L3Harris Technologies'],
    ['Costco Wholesale Corporation', 'Costco Wholesale'],
    ['JP Morgan Chase & Co.', 'JP Morgan Chase'],
    ['JPMorgan Chase & Co.', 'JPMorgan Chase'],
    ['Merck & Co., Inc.', 'Merck'],
    ['Alphabet Inc. Class A', 'Alphabet'],
    ['Accenture plc', 'Accenture'],
    ['Reliance Industries Ltd.', 'Reliance Industries'],
    ['KNACK PACKAGING LIMITED', 'Knack Packaging'],
    ['SENORES PHARMACEUTICALS L', 'Senores Pharmaceuticals'],
    ['United States Copper Index Fund', 'US Copper Index Fund'],
    ['iShares Global Clean Energy ETF', 'iShares Global Clean Energy ETF'],
    ['iShares Silver Trust', 'iShares Silver Trust'],
  ])('%s → %s', (stored, shown) => {
    expect(cleanSecurityName(stored)).toBe(shown);
  });

  it('keeps legal words that are part of the name', () => {
    expect(cleanSecurityName('Packaging Corporation of America')).toBe('Packaging Corporation of America');
    expect(cleanSecurityName('Bank of America Corporation')).toBe('Bank of America');
  });
});

describe('securityDisplayName', () => {
  it('falls back to the ticker, without its exchange, only when no name is stored', () => {
    expect(securityDisplayName('NUE', 'Nucor Corporation')).toBe('Nucor');
    expect(securityDisplayName('RELIANCE.NS')).toBe('RELIANCE');
    expect(securityDisplayName('RELIANCE.NS', 'RELIANCE.NS')).toBe('RELIANCE');
    expect(securityDisplayName('NUE', '  ')).toBe('NUE');
  });
});

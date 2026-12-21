import { agreedName, archiveUrl, cleanIssuerName, hitsOf, isEquityClass, issuerRowFor } from './edgarCusipService';

describe('EDGAR CUSIP lookup', () => {
  it('reads the issuer from an XML 13F information table', () => {
    const xml = `<?xml version="1.0"?><informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">
      <infoTable><nameOfIssuer>U.S. TREASURY NOTE 1.375%</nameOfIssuer><titleOfClass>BOND</titleOfClass><cusip>912828J50</cusip></infoTable>
      <infoTable><nameOfIssuer>DELTA FINANCIAL CORP COM</nameOfIssuer><titleOfClass>EQUITY</titleOfClass><cusip>247918105</cusip></infoTable>
    </informationTable>`;
    expect(issuerRowFor(xml, '247918105')).toEqual({ name: 'DELTA FINANCIAL CORP COM', titleOfClass: 'EQUITY' });
  });

  it('reads a namespaced XML table', () => {
    const xml = '<ns1:infoTable><ns1:nameOfIssuer>AT&amp;T INC</ns1:nameOfIssuer><ns1:titleOfClass>COM</ns1:titleOfClass><ns1:cusip>00206R102</ns1:cusip></ns1:infoTable>';
    expect(issuerRowFor(xml, '00206r102')).toEqual({ name: 'AT&T INC', titleOfClass: 'COM' });
  });

  it('reads the issuer from a fixed-width text 13F', () => {
    const txt = [
      'CONSTELLATION ENERGY GROUP     Common   210371100     4,371    100,000     SH',
      'DELTA FINANCIAL CORP           Common   247918105       155     15,000     SH           OTHER',
    ].join('\n');
    expect(issuerRowFor(txt, '247918105')).toEqual({ name: 'DELTA FINANCIAL CORP', titleOfClass: 'Common' });
  });

  it('returns null when the CUSIP is not a listed row', () => {
    expect(issuerRowFor('<infoTable><nameOfIssuer>X</nameOfIssuer><cusip>111111111</cusip></infoTable>', '247918105')).toBeNull();
  });

  it('cleans share-class words off the name and title-cases it', () => {
    expect(cleanIssuerName('DELTA FINANCIAL CORP COM')).toBe('Delta Financial Corp');
    expect(cleanIssuerName('ALPHABET INC CL A')).toBe('Alphabet Inc');
    expect(cleanIssuerName('Delta Financial Corp')).toBe('Delta Financial Corp');
  });

  it('takes the name most filings agree on', () => {
    expect(agreedName(['Delta Financial Corp', 'Delta Finl Corp', 'DELTA FINANCIAL CORP'])).toBe('Delta Financial Corp');
    expect(agreedName([])).toBeNull();
  });

  it('builds the archive URL from a search hit', () => {
    const [hit] = hitsOf({
      hits: { hits: [{ _id: '0000950164-05-000022:talon40686-13fhr.txt', _source: { ciks: ['0001316892'], adsh: '0000950164-05-000022' } }] },
    });
    expect(archiveUrl(hit)).toBe('https://www.sec.gov/Archives/edgar/data/1316892/000095016405000022/talon40686-13fhr.txt');
  });

  it('knows an equity class from a bond', () => {
    expect(isEquityClass('Common')).toBe(true);
    expect(isEquityClass('EQUITY')).toBe(true);
    expect(isEquityClass('BOND')).toBe(false);
    expect(isEquityClass(null)).toBe(false);
  });
});

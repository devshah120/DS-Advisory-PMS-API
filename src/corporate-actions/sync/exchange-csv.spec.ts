import { parseExchangeDate, parsePurpose, readExchangeCsv } from './exchange-csv';

describe('parsePurpose', () => {
  it.each([
    ['Dividend - Rs 10 Per Share', [{ kind: 'dividend', amount: 10, special: false }]],
    ['Interim Dividend - Rs 2.50 Per Share', [{ kind: 'dividend', amount: 2.5, special: false }]],
    ['Annual General Meeting/Dividend - Re 1/- Per Share', [{ kind: 'meeting' }, { kind: 'dividend', amount: 1, special: false }]],
    ['Dividend - Rs 10/- Per Share/Special Dividend - Rs 5/- Per Share', [{ kind: 'dividend', amount: 10, special: false }, { kind: 'dividend', amount: 5, special: true }]],
    ['Final Dividend - Rs. - 28.0000', [{ kind: 'dividend', amount: 28, special: false }]],
    ['Face Value Split (Sub-Division) - From Rs 10/- Per Share To Rs 2/- Per Share', [{ kind: 'split', oldRatio: 1, newRatio: 5 }]],
    ['Consolidation Of Shares From Re 1/- To Rs 10/-', [{ kind: 'split', oldRatio: 10, newRatio: 1 }]],
    ['Bonus 1:2', [{ kind: 'bonus', newShares: 1, heldShares: 2 }]],
    ['Bonus issue 4:1', [{ kind: 'bonus', newShares: 4, heldShares: 1 }]],
    ['Rights 1:15 @ Premium Rs 1257/-', [{ kind: 'rights', newShares: 1, heldShares: 15, price: 1262 }]],
    ['Rights 3:20 @ Price Rs 100/-', [{ kind: 'rights', newShares: 3, heldShares: 20, price: 100 }]],
    ['Demerger', [{ kind: 'demerger' }]],
    ['Scheme of Arrangement', [{ kind: 'demerger' }]],
    ['Amalgamation', [{ kind: 'merger' }]],
    ['Buy Back of Shares', [{ kind: 'buyback' }]],
    ['Annual General Meeting', [{ kind: 'meeting' }]],
  ])('%s', (purpose, events) => {
    const read = parsePurpose(purpose, 5);
    expect(read).toHaveLength(events.length);
    events.forEach((e, i) => expect(read[i]).toMatchObject(e));
  });

  it('keeps what it cannot read rather than guessing', () => {
    expect(parsePurpose('Dividend', null)).toEqual([{ kind: 'unreadable' }]);
    expect(parsePurpose('Bonus debentures 1:1', 10)).toEqual([{ kind: 'unreadable' }]);
  });
});

it('reads the date formats both exchanges use', () => {
  const iso = (s: string) => parseExchangeDate(s)?.toISOString().slice(0, 10) ?? null;
  expect(['14-Aug-2026', '14 Aug 2026', '14/08/2026', '2026-08-14'].map(iso)).toEqual(Array(4).fill('2026-08-14'));
  expect(['-', '', '31-Feb-2026'].map(iso)).toEqual([null, null, null]);
});

describe('readExchangeCsv', () => {
  const held = [
    { symbol: 'INFY.NS', company: 'Infosys', bseCode: '500209' },
    { symbol: 'HEG.NS', company: 'HEG', bseCode: null },
  ];
  const NSE = [
    '"SYMBOL","COMPANY NAME","SERIES","PURPOSE","FACE VALUE","EX-DATE","RECORD DATE","BOOK CLOSURE START DATE","BOOK CLOSURE END DATE"',
    '"INFY","Infosys Limited","EQ","Interim Dividend - Rs 20 Per Share/Special Dividend - Rs 8 Per Share","5","28-Oct-2026","28-Oct-2026","-","-"',
    '"HEG","HEG Limited","EQ","Demerger","10","16-Nov-2026","16-Nov-2026","-","-"',
    '"INFY","Infosys Limited","N1","Interest Payment","1000","02-Nov-2026","02-Nov-2026","-","-"',
    '"TCS","Tata Consultancy Services Limited","EQ","Bonus 1:1","1","02-Nov-2026","02-Nov-2026","-","-"',
    '"INFY","Infosys Limited","EQ","Dividend - Rs 22 Per Share","5","29-May-2026","29-May-2026","-","-"',
  ].join('\r\n');

  it('keeps events for held stocks, and counts the rest', () => {
    const reading = readExchangeCsv(NSE, held);
    expect(reading).toMatchObject({ exchange: 'NSE', totalRows: 5, notHeldCount: 2, beforeOpening: 1 });
    expect(reading.actions.map((a) => [a.symbol, a.actionType, a.cashAmount ?? null])).toEqual([
      ['HEG.NS', 'DEMERGER', null],
      ['INFY.NS', 'SPECIAL_DIVIDEND', 28],
    ]);
    // The original wording travels with the action, and so does the reason a person is needed.
    expect(reading.actions[0].details).toMatchObject({ rawPurpose: 'Demerger', needsReview: expect.any(String) });
    expect(reading.actions[1].details).toMatchObject({ components: [{ amount: 20, type: 'recurring' }, { amount: 8, type: 'special' }] });
  });

  it('matches a BSE file by its security code', () => {
    const bse = 'Security Code,Security Name,Company Name,Ex Date,Purpose,Record Date,BC Start Date,BC End Date,ND Start Date,ND End Date,Actual Payment Date\n500209,INFY,Infosys Ltd,28 Oct 2026,Interim Dividend - Rs. - 20.0000,28 Oct 2026,-,-,-,-,10 Nov 2026';
    const { exchange, actions } = readExchangeCsv(bse, held);
    expect(exchange).toBe('BSE');
    expect(actions[0]).toMatchObject({ symbol: 'INFY.NS', cashAmount: 20 });
    expect(actions[0].paymentDate?.toISOString().slice(0, 10)).toBe('2026-11-10');
  });

  it('refuses a file that is something else', () => {
    expect(() => readExchangeCsv('Name,Qty\nABC,10', held)).toThrow(/Purpose/);
  });
});

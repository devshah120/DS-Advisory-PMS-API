"""python -m unittest python/test_mf_extract.py  (from the API root)"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))

from mf_extract import convert_cas  # noqa: E402


CAMS_DETAILED = {
    "statement_period": {"from": "01-Apr-2025", "to": "30-Nov-2026"},
    "investor_info": {"name": "A Client", "email": "", "address": "", "mobile": ""},
    "cas_type": "DETAILED",
    "file_type": "CAMS",
    "folios": [
        {
            "folio": "1234567/89",
            "amc": "HDFC Mutual Fund",
            "schemes": [
                {
                    "scheme": "HDFC Flexi Cap Fund - Direct Plan - Growth",
                    "isin": "INF179K01UT0",
                    "amfi": "118955",
                    "rta": "CAMS",
                    "rta_code": "H02",
                    "open": "0",
                    "close": "41.237",
                    "close_calculated": "41.237",
                    "valuation": {"date": "2026-11-30", "nav": "2425.877", "value": "100036.0", "cost": "80005.0"},
                    "transactions": [
                        {"date": "2026-05-04", "description": "Purchase", "amount": "50000.0",
                         "units": "25.1", "nav": "1992.03", "balance": "25.1", "type": "PURCHASE"},
                        {"date": "2026-05-04", "description": "*** Stamp Duty ***", "amount": "2.5",
                         "units": None, "nav": None, "balance": None, "type": "STAMP_DUTY_TAX"},
                    ],
                }
            ],
        }
    ],
}

NSDL = {
    "statement_period": {"from": "01-Nov-2026", "to": "30-Nov-2026"},
    "investor_info": {"name": "A Client", "email": "", "address": "", "mobile": ""},
    "file_type": "NSDL",
    "accounts": [
        {
            "name": "NSDL Demat",
            "type": "NSDL",
            "folios": 1,
            "balance": "0",
            "owners": [],
            "equities": [{"isin": "INE002A01018", "num_shares": "10", "price": "1", "value": "10"}],
            "mutual_funds": [
                {"name": "Parag Parikh Flexi Cap Fund - Direct Growth", "isin": "INF879O01027",
                 "balance": "1200.5", "nav": "85.0", "value": "102042.5", "total_cost": "74851.18",
                 "avg_cost": "62.35", "folio": "998877"}
            ],
        }
    ],
}


class ConvertCasTest(unittest.TestCase):
    def test_cams_detailed_keeps_every_transaction_and_the_closing_holding(self):
        out = convert_cas(CAMS_DETAILED)
        self.assertEqual(out["tier"], "cas")
        self.assertEqual(out["source"], "CAMS DETAILED")
        self.assertEqual(len(out["transactions"]), 2)
        purchase = out["transactions"][0]
        self.assertEqual(purchase["isin"], "INF179K01UT0")
        self.assertEqual(purchase["folio"], "1234567/89")
        self.assertEqual(purchase["units"], 25.1)
        self.assertEqual(purchase["amount"], 50000.0)
        self.assertEqual(out["transactions"][1]["type"], "STAMP_DUTY_TAX")
        self.assertIsNone(out["transactions"][1]["units"])
        holding = out["holdings"][0]
        self.assertEqual(holding["units"], 41.237)
        self.assertEqual(holding["cost"], 80005.0)

    def test_summary_cas_yields_holdings_only(self):
        summary = dict(CAMS_DETAILED, cas_type="SUMMARY")
        out = convert_cas(summary)
        self.assertEqual(out["transactions"], [])
        self.assertEqual(len(out["holdings"]), 1)

    def test_nsdl_reads_funds_and_reports_skipped_equities(self):
        out = convert_cas(NSDL)
        self.assertEqual(out["source"], "NSDL CAS")
        self.assertEqual(len(out["holdings"]), 1)
        self.assertEqual(out["holdings"][0]["avgCost"], 62.35)
        self.assertEqual(out["holdings"][0]["asOf"], "30-Nov-2026")
        self.assertTrue(any("equity" in w for w in out["warnings"]))


if __name__ == "__main__":
    unittest.main()

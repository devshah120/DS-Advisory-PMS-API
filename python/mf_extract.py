#!/usr/bin/env python3
"""
Mutual fund statement extractor, run by the API as a short-lived child process.

Protocol
  stdin : one line of JSON ({"password": "..."}), a newline, then the raw PDF.
  stdout: one JSON document (see `emit`).
  exit 0 even on a parse failure; the failure is in the JSON's "error".

The PDF is read from stdin into memory and never written to disk, and the
password travels inside stdin rather than on the command line (where any user
on the host could read it from the process table).

Two tiers, tried in order:

  1. casparser  - a CAMS / KFintech / NSDL / CDSL Consolidated Account
                  Statement. Full transaction history (CAMS/KFin detailed) or
                  a holdings snapshot (summary CAS, NSDL/CDSL).
  2. pdfplumber - any other PDF: every table on every page, with both the
                  ruled-lines and the text-alignment strategy, plus the page
                  text laid out by column. Recognising which columns hold the
                  ISIN, units and cost is done by the API, which has the AMFI
                  master to resolve names against; this script only extracts.
"""

import io
import json
import sys
import traceback

MAX_PAGES = 200
MAX_TABLE_ROWS = 5000


def emit(payload):
    sys.stdout.write(json.dumps(payload, default=str))
    sys.stdout.flush()


def as_float(value):
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


# -- Tier 1: Consolidated Account Statements ------------------------------------


def convert_cas(cas):
    """casparser's JSON (either issuer family) as the API's statement shape."""
    out = {
        "tier": "cas",
        "source": None,
        "statementPeriod": cas.get("statement_period"),
        "investorName": (cas.get("investor_info") or {}).get("name"),
        "transactions": [],
        "holdings": [],
        "warnings": list(cas.get("parse_warnings") or []),
    }

    if "folios" in cas:
        # CAMS / KFintech: folio -> scheme -> transactions.
        out["source"] = "%s %s" % (cas.get("file_type") or "CAS", cas.get("cas_type") or "")
        detailed = (cas.get("cas_type") or "").upper() == "DETAILED"
        for folio in cas.get("folios") or []:
            for scheme in folio.get("schemes") or []:
                base = {
                    "isin": scheme.get("isin"),
                    "amfi": scheme.get("amfi"),
                    "scheme": scheme.get("scheme"),
                    "folio": folio.get("folio"),
                    "amc": folio.get("amc"),
                }
                valuation = scheme.get("valuation") or {}
                out["holdings"].append(
                    dict(
                        base,
                        units=as_float(scheme.get("close")),
                        nav=as_float(valuation.get("nav")),
                        value=as_float(valuation.get("value")),
                        cost=as_float(valuation.get("cost")),
                        asOf=valuation.get("date"),
                        openingUnits=as_float(scheme.get("open")),
                    )
                )
                if not detailed:
                    continue
                for txn in scheme.get("transactions") or []:
                    out["transactions"].append(
                        dict(
                            base,
                            date=txn.get("date"),
                            type=txn.get("type"),
                            description=txn.get("description"),
                            units=as_float(txn.get("units")),
                            nav=as_float(txn.get("nav")),
                            amount=as_float(txn.get("amount")),
                            balance=as_float(txn.get("balance")),
                        )
                    )
    else:
        # NSDL / CDSL: demat accounts, holdings only. Equities in the same CAS
        # are reported as a warning, not imported - they belong to the
        # contract-note and broker-holdings path.
        out["source"] = "%s CAS" % (cas.get("file_type") or "Depository")
        end = (cas.get("statement_period") or {}).get("to")
        equities = 0
        for account in cas.get("accounts") or []:
            equities += len(account.get("equities") or [])
            for mf in account.get("mutual_funds") or []:
                out["holdings"].append(
                    {
                        "isin": mf.get("isin"),
                        "amfi": mf.get("amfi"),
                        "scheme": mf.get("name"),
                        "folio": mf.get("folio"),
                        "amc": None,
                        "units": as_float(mf.get("balance")),
                        "nav": as_float(mf.get("nav")),
                        "value": as_float(mf.get("value")),
                        "cost": as_float(mf.get("total_cost")),
                        "avgCost": as_float(mf.get("avg_cost")),
                        "asOf": end,
                    }
                )
        if equities:
            out["warnings"].append(
                "%d equity holding(s) in this CAS were not imported: equities come in "
                "through contract notes." % equities
            )
    return out


def try_casparser(data, password):
    """The CAS as a statement; None when the PDF is not a CAS casparser knows."""
    try:
        import casparser
        from casparser.exceptions import IncorrectPasswordError, ParserException
    except ImportError:
        return None, "casparser is not installed"

    try:
        raw = casparser.read_cas_pdf(io.BytesIO(data), password or "", output="json")
    except IncorrectPasswordError:
        raise
    except ParserException as exc:
        return None, str(exc)
    except Exception as exc:  # pypdfium2 / pydantic errors on a non-CAS PDF
        if is_password_error(exc):
            raise IncorrectPasswordError(str(exc))
        return None, str(exc)

    cas = json.loads(raw) if isinstance(raw, str) else raw
    statement = convert_cas(cas)
    if not statement["holdings"] and not statement["transactions"]:
        return None, "casparser read the PDF but found no schemes"
    return statement, None


def is_password_error(exc):
    text = ("%s %s" % (type(exc).__name__, exc)).lower()
    return "password" in text or "encrypt" in text


# -- Tier 2: any PDF ------------------------------------------------------------

TABLE_STRATEGIES = {
    "lines": {"vertical_strategy": "lines", "horizontal_strategy": "lines"},
    "text": {"vertical_strategy": "text", "horizontal_strategy": "text"},
}


def clean_cell(cell):
    if cell is None:
        return ""
    return " ".join(str(cell).split())


def extract_generic(data, password):
    import pdfplumber

    tables = []
    lines = []
    with pdfplumber.open(io.BytesIO(data), password=password or None) as pdf:
        for number, page in enumerate(pdf.pages[:MAX_PAGES], start=1):
            for name, settings in TABLE_STRATEGIES.items():
                try:
                    found = page.extract_tables(settings)
                except Exception:
                    found = []
                for table in found:
                    rows = [[clean_cell(c) for c in row] for row in table[:MAX_TABLE_ROWS]]
                    rows = [r for r in rows if any(r)]
                    if len(rows) >= 1 and max(len(r) for r in rows) >= 2:
                        tables.append({"page": number, "strategy": name, "rows": rows})
            try:
                text = page.extract_text(layout=True) or ""
            except Exception:
                text = page.extract_text() or ""
            lines.extend(line.rstrip() for line in text.splitlines() if line.strip())

    return {
        "tier": "pdf-tables",
        "source": "PDF",
        "tables": tables,
        "lines": lines,
        "transactions": [],
        "holdings": [],
        "warnings": [],
    }


def main():
    raw = sys.stdin.buffer.read()
    newline = raw.find(b"\n")
    if newline < 0:
        emit({"error": "bad-input", "message": "Missing header line"})
        return
    header = json.loads(raw[:newline].decode("utf-8") or "{}")
    data = raw[newline + 1 :]
    password = header.get("password") or ""

    try:
        from casparser.exceptions import IncorrectPasswordError
    except ImportError:
        IncorrectPasswordError = None  # noqa: N806

    cas_note = None
    try:
        statement, cas_note = try_casparser(data, password)
    except Exception as exc:
        if IncorrectPasswordError and isinstance(exc, IncorrectPasswordError):
            emit({"error": "password", "message": "The PDF password is missing or wrong"})
            return
        statement, cas_note = None, str(exc)

    if statement is None:
        try:
            statement = extract_generic(data, password)
        except Exception as exc:
            if is_password_error(exc):
                emit({"error": "password", "message": "The PDF password is missing or wrong"})
                return
            emit({"error": "unreadable", "message": "Could not read the PDF: %s" % exc})
            return
        statement["casNote"] = cas_note

    emit(statement)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # never a bare traceback on stdout
        emit({"error": "crash", "message": str(exc), "trace": traceback.format_exc()[-2000:]})

#!/usr/bin/env python3
"""
Extract HomeData JSON from a SmartCredit 3-bureau PDF using Gemini (google-genai).

Usage:
  export GEMINI_API_KEY="YOUR_KEY"
  python extract_home_data_from_pdf.py \
    --pdf "3-Bureau Credit Report _ Scores _ SmartCredit (1).pdf" \
    --uid "USER_UID" \
    --out home_data.json \
    --model "gemini-2.5-flash" \
    --delete-upload
"""

import argparse
import json
import os
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from google import genai
from google.genai import types


def iso_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def money_to_float(v: Any) -> float:
    if v is None:
        return 0.0
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip()
    # remove commas, $, % and spaces
    s = s.replace(",", "").replace("$", "").replace("%", "").strip()
    try:
        return float(s)
    except ValueError:
        # fallback: keep only first number-like token
        import re

        m = re.search(r"-?\d+(\.\d+)?", s)
        return float(m.group(0)) if m else 0.0


def parse_date_to_iso(v: Any) -> Optional[str]:
    """Accepts 'MM/DD/YYYY', 'YYYY-MM-DD', ISO, or returns None."""
    if v is None:
        return None
    if isinstance(v, str):
        s = v.strip()
        if not s or s == "--":
            return None
        # Try ISO first
        try:
            dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
            return dt.date().isoformat()
        except Exception:
            pass
        # Try MM/DD/YYYY
        parts = s.split("/")
        if len(parts) == 3:
            mm, dd, yy = parts
            try:
                dt = datetime(int(yy), int(mm), int(dd), tzinfo=timezone.utc)
                return dt.date().isoformat()
            except Exception:
                return None
        return None
    return None


def build_home_data_schema() -> Dict[str, Any]:
    """
    JSON Schema for your HomeData model.
    Uses standard JSON schema + nullable fields via anyOf, per google-genai docs.
    """
    nullable_string = {"anyOf": [{"type": "string"}, {"type": "null"}]}
    date_string = {"type": "string", "description": "Date string in YYYY-MM-DD (preferred) or ISO8601."}

    return {
        "title": "HomeData",
        "type": "object",
        "required": [
            "id",
            "uid",
            "creditScore",
            "accounts",
            "collections",
            "totalDebt",
            "utilizationRate",
            "openAccounts",
            "negativeItems",
            "recommendations",
            "importedAt",
            "updatedAt",
        ],
        "properties": {
            "id": {"type": "string"},
            "uid": {"type": "string"},
            "creditScore": {"type": "number"},
            "totalDebt": {"type": "number"},
            "utilizationRate": {"type": "number"},
            "openAccounts": {"type": "integer"},
            "negativeItems": {"type": "integer"},
            "recommendations": {"type": "array", "items": {"type": "string"}},
            "importedAt": {"type": "string"},
            "updatedAt": {"type": "string"},
            "accounts": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": [
                        "accountId",
                        "creditor",
                        "accountType",
                        "balance",
                        "creditLimit",
                        "monthlyPayment",
                        "status",
                        "daysDelinquent",
                        "openDate",
                        "lastPaymentDate",
                    ],
                    "properties": {
                        "accountId": {"type": "string"},
                        "creditor": {"type": "string"},
                        "accountType": {"type": "string"},
                        "balance": {"type": "number"},
                        "creditLimit": {"type": "number"},
                        "monthlyPayment": {"type": "number"},
                        "status": {"type": "string"},
                        "daysDelinquent": {"type": "integer"},
                        "openDate": date_string,
                        "lastPaymentDate": {"anyOf": [date_string, {"type": "null"}]},
                    },
                },
            },
            "collections": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": [
                        "collectionId",
                        "originalCreditor",
                        "collectionAgency",
                        "originalAmount",
                        "currentBalance",
                        "status",
                        "dateReported",
                        "dateOfFirstDelinquency",
                        "settlementDate",
                        "eligible",
                    ],
                    "properties": {
                        "collectionId": {"type": "string"},
                        "originalCreditor": {"type": "string"},
                        "collectionAgency": {"type": "string"},
                        "originalAmount": {"type": "number"},
                        "currentBalance": {"type": "number"},
                        "status": {"type": "string"},
                        "dateReported": date_string,
                        "dateOfFirstDelinquency": date_string,
                        "settlementDate": {"anyOf": [date_string, {"type": "null"}]},
                        "eligible": {"type": "boolean"},
                    },
                },
            },
        },
    }


def post_process(home: Dict[str, Any], uid: str) -> Dict[str, Any]:
    """
    Normalize types + fill fallbacks so it matches your Dart parsing expectations.
    """
    home["uid"] = home.get("uid") or uid
    home["id"] = home.get("id") or f"homeData_{int(datetime.now().timestamp() * 1000)}"
    home["importedAt"] = home.get("importedAt") or iso_now()
    home["updatedAt"] = home.get("updatedAt") or iso_now()

    # Normalize numeric fields
    home["creditScore"] = money_to_float(home.get("creditScore"))
    home["totalDebt"] = money_to_float(home.get("totalDebt"))
    home["utilizationRate"] = money_to_float(home.get("utilizationRate"))
    home["openAccounts"] = int(home.get("openAccounts") or 0)
    home["negativeItems"] = int(home.get("negativeItems") or 0)

    # Accounts
    accounts: List[Dict[str, Any]] = []
    for a in home.get("accounts", []) or []:
        a = dict(a)
        a["balance"] = money_to_float(a.get("balance"))
        a["creditLimit"] = money_to_float(a.get("creditLimit"))
        a["monthlyPayment"] = money_to_float(a.get("monthlyPayment"))
        a["daysDelinquent"] = int(a.get("daysDelinquent") or 0)
        # Dates -> ISO YYYY-MM-DD where possible
        a["openDate"] = parse_date_to_iso(a.get("openDate")) or datetime.now(timezone.utc).date().isoformat()
        a["lastPaymentDate"] = parse_date_to_iso(a.get("lastPaymentDate"))
        accounts.append(a)
    home["accounts"] = accounts

    # Collections
    cols: List[Dict[str, Any]] = []
    for c in home.get("collections", []) or []:
        c = dict(c)
        c["originalAmount"] = money_to_float(c.get("originalAmount"))
        c["currentBalance"] = money_to_float(c.get("currentBalance"))
        c["dateReported"] = parse_date_to_iso(c.get("dateReported")) or datetime.now(timezone.utc).date().isoformat()
        c["dateOfFirstDelinquency"] = parse_date_to_iso(c.get("dateOfFirstDelinquency")) or datetime.now(timezone.utc).date().isoformat()
        c["settlementDate"] = parse_date_to_iso(c.get("settlementDate"))
        c["eligible"] = bool(c.get("eligible"))
        cols.append(c)
    home["collections"] = cols

    # If utilizationRate missing/zero, derive from revolving-like accounts
    if home["utilizationRate"] <= 0:
        total_bal = 0.0
        total_lim = 0.0
        for a in accounts:
            if "credit" in (a.get("accountType", "").lower()):
                total_bal += money_to_float(a.get("balance"))
                total_lim += money_to_float(a.get("creditLimit"))
        if total_lim > 0:
            home["utilizationRate"] = (total_bal / total_lim) * 100.0

    # If totalDebt missing/zero, derive from accounts + collections
    if home["totalDebt"] <= 0:
        home["totalDebt"] = sum(money_to_float(a.get("balance")) for a in accounts) + sum(
            money_to_float(c.get("currentBalance")) for c in cols
        )

    home["recommendations"] = list(home.get("recommendations") or [])
    return home


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", required=True, help="Path to SmartCredit 3-bureau PDF")
    ap.add_argument("--out", default="home_data.json", help="Output JSON file path")
    ap.add_argument("--uid", default="local-user", help="User UID to place in JSON")
    ap.add_argument("--model", default="gemini-2.5-flash", help="Gemini model name")
    ap.add_argument(
        "--api-key",
        default=os.getenv("GEMINI_API_KEY", ""),
        help="Gemini API key (or set env GEMINI_API_KEY)",
    )
    ap.add_argument(
        "--delete-upload",
        action="store_true",
        help="Delete the uploaded file from the Files API after extraction",
    )
    args = ap.parse_args()

    if not args.api_key:
        raise SystemExit("Missing API key. Set GEMINI_API_KEY env var or pass --api-key.")

    client = genai.Client(api_key=args.api_key)

    # Upload the PDF and reference it by URI (documented for PDFs).
    print(f"⏳ Uploading PDF: {args.pdf}...")
    uploaded = client.files.upload(file=args.pdf)
    print(f"✅ Uploaded: {uploaded.uri}")

    schema = build_home_data_schema()

    prompt = f"""
You are extracting structured credit-report data from a SmartCredit 3-bureau PDF.

Return ONLY JSON that matches the provided schema:
- Include creditScore (overall score if present; otherwise best available bureau score).
- accounts[] should list each credit account found in the report.
- collections[] should list each collection item found in the report.
- totalDebt: prefer the report's total balances/debt; if not explicit, sum account balances + collection balances.
- utilizationRate: if not explicit, compute (sum revolving balances / sum revolving credit limits)*100.
- openAccounts: prefer report summary; else count accounts that are Open.
- negativeItems: prefer report summary (delinquent/derogatory/public records/collections). If not explicit, estimate:
  derogatory accounts + collections count + public records count.
- Dates: output "YYYY-MM-DD" when possible; otherwise null where allowed.
- Put uid="{args.uid}".
- recommendations: array of actionable credit-improvement recommendations based on the report.
"""

    # Ask for JSON output with schema.
    print("⏳ Extracting data from PDF with Gemini...")
    response = client.models.generate_content(
        model=args.model,
        contents=[
            prompt,
            types.Part.from_uri(file_uri=uploaded.uri, mime_type="application/pdf"),
        ],
        config={
            "temperature": 0,
            "response_mime_type": "application/json",
            "response_json_schema": schema,
        },
    )

    # response.parsed is preferred when using schema; fallback to response.text.
    home = response.parsed if getattr(response, "parsed", None) else json.loads(response.text)

    home = post_process(home, uid=args.uid)

    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(home, f, indent=2, ensure_ascii=False)

    if args.delete_upload:
        client.files.delete(name=uploaded.name)
        print("✅ Deleted uploaded file from API")

    print(f"✅ Saved: {args.out}")
    print(f"   Credit Score: {home['creditScore']}")
    print(f"   Total Debt: ${home['totalDebt']:.2f}")
    print(f"   Utilization Rate: {home['utilizationRate']:.1f}%")
    print(f"   Accounts: {len(home['accounts'])}")
    print(f"   Collections: {len(home['collections'])}")


if __name__ == "__main__":
    main()

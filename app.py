#!/usr/bin/env python3
"""清算价值分析台 —— 本地 Web 服务

启动：python3 app.py [--port 8765]
数据：东方财富公开行情 / 财报接口（仅依赖 requests），清算折扣来自 data/industries.json（可在页面编辑）
"""
import argparse
import json
import os
import shutil
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

import requests

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
DEFAULT_INDUSTRY_FILE = os.path.join(DATA_DIR, "industries.default.json")
INDUSTRY_FILE = os.path.join(DATA_DIR, "industries.json")

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0 Safari/537.36"
    ),
    "Referer": "https://emweb.securities.eastmoney.com/",
}
BALANCE_URL = "https://datacenter.eastmoney.com/securities/api/data/v1/get"
QUOTE_URL = "https://push2.eastmoney.com/api/qt/stock/get"
SEARCH_URL = "https://searchapi.eastmoney.com/api/suggest/get"
SEARCH_TOKEN = "D43BF722C8E33BDC906FB84D85E326E8"

_industry_lock = threading.Lock()

# ---------------------------------------------------------------------------
# 账目科目 → 清算折扣分类
#   cash        货币资金 / 交易性金融资产        固定 100%
#   receivable  应收票据及应收账款 / 应收款项融资  行业「应收类」区间
#   inventory   存货                            行业「存货」区间
#   noncurrent  固定资产 / 在建工程 / 无形资产等    行业「长期资产」区间
#   other       其余科目（商誉、长期股权投资、预付等）默认 0%，可在页面按行覆盖
# ---------------------------------------------------------------------------
CURRENT_ITEMS = [
    ("MONETARYFUNDS", "货币资金", "cash"),
    ("TRADE_FINASSET", "交易性金融资产", "cash"),
    ("NOTE_ACCOUNTS_RECE", "应收票据及应收账款", "receivable"),
    ("FINANCE_RECE", "应收款项融资", "receivable"),
    ("PREPAYMENT", "预付款项", "other"),
    ("TOTAL_OTHER_RECE", "其他应收款", "other"),
    ("INVENTORY", "存货", "inventory"),
    ("CONTRACT_ASSET", "合同资产", "other"),
    ("HOLDSALE_ASSET", "持有待售资产", "other"),
    ("NONCURRENT_ASSET_1YEAR", "一年内到期的非流动资产", "other"),
    ("OTHER_CURRENT_ASSET", "其他流动资产", "other"),
]

NONCURRENT_ITEMS = [
    ("FIXED_ASSET", "固定资产", "noncurrent"),
    ("CIP", "在建工程", "noncurrent"),
    ("INVEST_REALESTATE", "投资性房地产", "noncurrent"),
    ("INTANGIBLE_ASSET", "无形资产", "noncurrent"),
    ("DEVELOP_EXPENSE", "开发支出", "noncurrent"),
    ("OIL_GAS_ASSET", "油气资产", "noncurrent"),
    ("PRODUCTIVE_BIOLOGY_ASSET", "生产性生物资产", "noncurrent"),
    ("USERIGHT_ASSET", "使用权资产", "other"),
    ("GOODWILL", "商誉", "other"),
    ("LONG_EQUITY_INVEST", "长期股权投资", "other"),
    ("OTHER_NONCURRENT_FINASSET", "其他非流动金融资产", "other"),
    ("CREDITOR_INVEST", "债权投资", "other"),
    ("OTHER_CREDITOR_INVEST", "其他债权投资", "other"),
    ("DEFER_TAX_ASSET", "递延所得税资产", "other"),
    ("LONG_PREPAID_EXPENSE", "长期待摊费用", "other"),
    ("OTHER_NONCURRENT_ASSET", "其他非流动资产", "other"),
]

# 轧差行低于该金额（元）则忽略：0.01 亿元
RESIDUAL_MIN = 1e6


def _num(v):
    if v is None or v == "" or v == "-":
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _sum(a, b):
    vals = [x for x in (a, b) if x is not None]
    return sum(vals) if vals else None


def to_secucode(code):
    code = str(code).strip()
    if not code.isdigit() or len(code) != 6:
        raise ValueError("请输入 6 位 A 股代码")
    if code.startswith("6"):
        market = "SH"
    elif code.startswith(("0", "3")):
        market = "SZ"
    elif code.startswith(("4", "8", "92")):
        market = "BJ"
    else:
        raise ValueError("暂仅支持 A 股代码（沪 / 深 / 北交所）")
    return f"{code}.{market}"


def fetch_json(url, params, timeout=15):
    resp = requests.get(url, params=params, headers=HEADERS, timeout=timeout)
    resp.raise_for_status()
    return resp.json()


# ------------------------------- 行情 / 搜索 --------------------------------
def fetch_quote(code):
    secid = ("1." if code.startswith("6") else "0.") + code
    data = fetch_json(
        QUOTE_URL,
        {"secid": secid, "fields": "f43,f57,f58,f84,f85,f116,f117,f127"},
    ).get("data") or {}
    price = _num(data.get("f43"))
    return {
        "code": code,
        "name": data.get("f58") or "",
        "price": round(price / 100, 4) if price is not None else None,
        "shares": _num(data.get("f84")),
        "market_cap": _num(data.get("f116")),
        "industry": data.get("f127") or "",
    }


def search_stocks(query):
    q = (query or "").strip()
    if not q:
        return []
    j = fetch_json(
        SEARCH_URL,
        {"input": q, "type": 14, "token": SEARCH_TOKEN, "count": 10},
    )
    items = ((j.get("QuotationCodeTable") or {}).get("Data")) or []
    out = []
    for it in items:
        if it.get("Classify") != "AStock":
            continue
        out.append(
            {
                "code": it.get("Code"),
                "name": it.get("Name"),
                "market": it.get("SecurityTypeName") or "",
                "quote_id": it.get("QuoteID"),
            }
        )
    return out


# ------------------------------- 财报数据 ----------------------------------
# 不同行业的资产负债表模板不同：一般企业 / 银行 / 保险 / 证券
STATEMENTS = [
    ("GBALANCE", "RPT_F10_FINANCE_GBALANCE", "通用企业资产负债表"),
    ("BBALANCE", "RPT_F10_FINANCE_BBALANCE", "银行资产负债表"),
    ("IBALANCE", "RPT_F10_FINANCE_IBALANCE", "保险资产负债表"),
    ("SBALANCE", "RPT_F10_FINANCE_SBALANCE", "证券资产负债表"),
]


def fetch_reports(secucode, limit=12):
    """按报表模板依次尝试，返回 (报表列表, 模板代码, 模板名称, 实际使用的 secucode)。"""
    candidates = [secucode]
    if secucode.endswith(".BJ"):
        # 部分北交所/新三板代码在数据源中使用 .NQ 后缀
        candidates.append(secucode[:-3] + ".NQ")
    for cand in candidates:
        for code, report_name, label in STATEMENTS:
            j = fetch_json(
                BALANCE_URL,
                {
                    "reportName": report_name,
                    "columns": "ALL",
                    "filter": f'(SECUCODE="{cand}")',
                    "pageNumber": 1,
                    "pageSize": limit,
                    "sortTypes": -1,
                    "sortColumns": "REPORT_DATE",
                },
            )
            data = ((j.get("result") or {}).get("data")) or []
            if data:
                return data, code, label, cand
    return [], "GBALANCE", "通用企业资产负债表", secucode


def report_meta(d):
    date = (d.get("REPORT_DATE") or "")[:10]
    return {
        "date": date,
        "name": d.get("REPORT_DATE_NAME") or date,
        "type": d.get("REPORT_TYPE") or "",
        "currency": d.get("CURRENCY") or "CNY",
    }


def build_rows(d):
    rows = []

    def add(key, name, category, group, amount):
        if amount is not None and amount > 0.005:
            rows.append(
                {
                    "key": key,
                    "name": name,
                    "category": category,
                    "group": group,
                    "amount": round(amount, 2),
                }
            )
            return amount
        return 0.0

    current_listed = 0.0
    for key, name, category in CURRENT_ITEMS:
        if key == "TRADE_FINASSET":
            amount = _sum(_num(d.get("TRADE_FINASSET")), _num(d.get("FVTPL_FINASSET")))
        elif key == "NOTE_ACCOUNTS_RECE":
            amount = _num(d.get(key))
            if amount is None:
                amount = _sum(_num(d.get("NOTE_RECE")), _num(d.get("ACCOUNTS_RECE")))
        else:
            amount = _num(d.get(key))
        current_listed += add(key, name, category, "current", amount)

    has_split = _num(d.get("TOTAL_CURRENT_ASSETS")) is not None

    if has_split:
        residual_current = (_num(d.get("TOTAL_CURRENT_ASSETS")) or 0.0) - current_listed
        if residual_current >= RESIDUAL_MIN:
            add(
                "OTHER_CURRENT_RESIDUAL",
                "其他未单列流动资产（轧差）",
                "other",
                "current",
                residual_current,
            )

    noncurrent_listed = 0.0
    for key, name, category in NONCURRENT_ITEMS:
        noncurrent_listed += add(key, name, category, "noncurrent", _num(d.get(key)))

    if has_split:
        residual_noncurrent = (
            (_num(d.get("TOTAL_NONCURRENT_ASSETS")) or 0.0) - noncurrent_listed
        )
        if residual_noncurrent >= RESIDUAL_MIN:
            add(
                "OTHER_NONCURRENT_RESIDUAL",
                "其他未单列非流动资产（轧差）",
                "other",
                "noncurrent",
                residual_noncurrent,
            )
    else:
        # 银行 / 保险 / 证券报表不区分流动与非流动，用总资产轧差兜住剩余科目
        residual_total = (
            (_num(d.get("TOTAL_ASSETS")) or 0.0) - current_listed - noncurrent_listed
        )
        if residual_total >= RESIDUAL_MIN:
            add(
                "OTHER_ASSET_RESIDUAL",
                "其他未单列资产（轧差）",
                "other",
                "noncurrent",
                residual_total,
            )

    return rows


def build_liabilities(d):
    total_equity = _num(d.get("TOTAL_EQUITY"))
    minority = _num(d.get("MINORITY_EQUITY")) or 0.0
    parent = _num(d.get("TOTAL_PARENT_EQUITY"))
    if parent is None and total_equity is not None:
        parent = total_equity - minority
    return {
        "total_assets": _num(d.get("TOTAL_ASSETS")),
        "current_assets": _num(d.get("TOTAL_CURRENT_ASSETS")),
        "noncurrent_assets": _num(d.get("TOTAL_NONCURRENT_ASSETS")),
        "total_liabilities": _num(d.get("TOTAL_LIABILITIES")) or 0.0,
        "current_liabilities": _num(d.get("TOTAL_CURRENT_LIAB")),
        "noncurrent_liabilities": _num(d.get("TOTAL_NONCURRENT_LIAB")),
        "total_equity": total_equity,
        "parent_equity": parent,
        "minority_equity": minority,
        "share_capital": _num(d.get("SHARE_CAPITAL")),
    }


# ------------------------------- 行业折扣表 --------------------------------
def ensure_industry_file():
    os.makedirs(DATA_DIR, exist_ok=True)
    if not os.path.exists(INDUSTRY_FILE):
        shutil.copyfile(DEFAULT_INDUSTRY_FILE, INDUSTRY_FILE)


def load_industries():
    ensure_industry_file()
    with open(INDUSTRY_FILE, "r", encoding="utf-8") as f:
        return json.load(f)


def _rate_triplet(v, label):
    if not isinstance(v, (list, tuple)) or len(v) != 3:
        raise ValueError(f"{label} 需填写 3 个百分比（下限 / 均值 / 上限）")
    nums = []
    for x in v:
        try:
            f = float(x)
        except (TypeError, ValueError):
            raise ValueError(f"{label} 必须是数字")
        if f != f:  # NaN
            raise ValueError(f"{label} 必须是数字")
        nums.append(max(0.0, min(100.0, round(f, 2))))
    low, mean, high = nums
    if low > high:
        low, high = high, low
    mean = min(max(mean, low), high)
    return [low, mean, high]


def normalize_table(data):
    if not isinstance(data, dict):
        raise ValueError("数据格式错误")
    inds = data.get("industries")
    if not isinstance(inds, list) or not inds:
        raise ValueError("行业列表不能为空")
    out = []
    seen = set()
    for it in inds:
        if not isinstance(it, dict):
            raise ValueError("行业条目格式错误")
        name = str(it.get("name") or "").strip()
        if not name:
            raise ValueError("行业名称不能为空")
        if name in seen:
            raise ValueError(f"行业名称重复：{name}")
        seen.add(name)
        keywords = [
            str(k).strip() for k in (it.get("keywords") or []) if str(k).strip()
        ]
        entry = {
            "id": str(it.get("id") or f"custom-{len(out)}"),
            "name": name[:30],
            "keywords": keywords,
            "receivable": _rate_triplet(it.get("receivable"), f"「{name}」应收账款"),
            "inventory": _rate_triplet(it.get("inventory"), f"「{name}」存货"),
            "noncurrent": _rate_triplet(it.get("noncurrent"), f"「{name}」长期资产"),
        }
        if str(it.get("note") or "").strip():
            entry["note"] = str(it["note"]).strip()[:200]
        if it.get("warning"):
            entry["warning"] = True
        out.append(entry)

    general_means = data.get("general_means") or {}
    result = {
        "version": int(data.get("version") or 1),
        "updated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "note": str(
            data.get("note")
            or "行业区间为经验估计值，用于展示不同行业资产变现能力的差异，不代表官方统计，可在页面中修改。"
        ),
        "general_means": {
            "receivable": float(general_means.get("receivable", 80)),
            "inventory": float(general_means.get("inventory", 66)),
            "noncurrent": float(general_means.get("noncurrent", 15)),
        },
        "industries": out,
    }
    return result


def save_industries(data):
    normalized = normalize_table(data)
    with _industry_lock:
        with open(INDUSTRY_FILE, "w", encoding="utf-8") as f:
            json.dump(normalized, f, ensure_ascii=False, indent=2)
    return normalized


def reset_industries():
    with _industry_lock:
        shutil.copyfile(DEFAULT_INDUSTRY_FILE, INDUSTRY_FILE)
    return load_industries()


def match_industry(em_industry, table):
    name = (em_industry or "").strip()
    for entry in table.get("industries", []):
        if entry.get("id") == "general":
            continue
        for kw in entry.get("keywords", []):
            if kw and kw in name:
                return {
                    "id": entry["id"],
                    "name": entry["name"],
                    "matched": True,
                    "em_industry": name,
                }
    fallback = next(
        (e for e in table.get("industries", []) if e.get("id") == "general"), None
    )
    if fallback is None:
        fallback = table["industries"][-1]
    return {
        "id": fallback["id"],
        "name": fallback["name"],
        "matched": False,
        "em_industry": name,
    }


# ------------------------------- 分析聚合 ----------------------------------
def analyze(code, date=None):
    secucode = to_secucode(code)
    reports_raw, statement_code, statement_label, used_code = fetch_reports(
        secucode, limit=12
    )
    if not reports_raw:
        raise ValueError(f"未查询到 {code} 的资产负债表数据")

    target = None
    if date:
        target = next(
            (r for r in reports_raw if (r.get("REPORT_DATE") or "")[:10] == date), None
        )
        if target is None:
            raise ValueError(f"未找到报告期 {date} 的财报数据")

    quote = {}
    try:
        quote = fetch_quote(code)
    except Exception:
        quote = {"code": code, "name": "", "price": None, "shares": None,
                 "market_cap": None, "industry": ""}

    if target is None:
        target = reports_raw[0]
    if not quote.get("name"):
        quote["name"] = target.get("SECURITY_NAME_ABBR") or ""

    table = load_industries()
    match = match_industry(quote.get("industry"), table)

    shares = quote.get("shares")
    meta = report_meta(target)
    liabilities = build_liabilities(target)
    if not shares:
        shares = liabilities.get("share_capital")

    reports = []
    for r in reports_raw:
        m = report_meta(r)
        reports.append({"date": m["date"], "name": m["name"], "type": m["type"]})

    return {
        "stock": {
            "code": code,
            "name": quote.get("name") or "",
            "secucode": used_code,
            "price": quote.get("price"),
            "shares": shares,
            "market_cap": quote.get("market_cap"),
            "em_industry": quote.get("industry") or "",
            "industry_match": match,
        },
        "statement": {"code": statement_code, "label": statement_label},
        "report": meta,
        "reports": reports,
        "rows": build_rows(target),
        "liabilities": liabilities,
    }


# ------------------------------- HTTP 服务 ---------------------------------
class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=BASE_DIR, **kwargs)

    def log_message(self, fmt, *args):
        pass

    def _send_json(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_file(self, path):
        if not os.path.isfile(path):
            self.send_error(404)
            return
        ctype = {
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".json": "application/json; charset=utf-8",
            ".svg": "image/svg+xml",
            ".ico": "image/x-icon",
        }.get(os.path.splitext(path)[1], "application/octet-stream")
        with open(path, "rb") as f:
            body = f.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        try:
            if path == "/" or path == "/index.html":
                return self._send_file(os.path.join(BASE_DIR, "static", "index.html"))

            if path == "/api/industries":
                return self._send_json(load_industries())

            if path == "/api/search":
                q = (qs.get("q") or [""])[0]
                return self._send_json({"items": search_stocks(q)})

            if path == "/api/analyze":
                code = (qs.get("code") or [""])[0].strip()
                date = (qs.get("date") or [""])[0].strip() or None
                if not code:
                    raise ValueError("请输入股票代码")
                return self._send_json(analyze(code, date))

            # 静态资源
            rel = path.lstrip("/")
            if rel.startswith("static/") or rel.startswith("data/"):
                target = os.path.normpath(os.path.join(BASE_DIR, rel))
                if not target.startswith(BASE_DIR):
                    self.send_error(403)
                    return
                if rel.startswith("data/"):
                    self.send_error(403)
                    return
                return self._send_file(target)

            self.send_error(404)
        except ValueError as e:
            self._send_json({"error": str(e)}, 400)
        except requests.RequestException as e:
            self._send_json({"error": f"数据源请求失败，请稍后重试（{e.__class__.__name__}）"}, 502)
        except Exception as e:  # noqa: BLE001
            self._send_json({"error": f"服务内部错误：{e}"}, 500)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            if path == "/api/industries":
                data = json.loads(raw.decode("utf-8") or "{}")
                saved = save_industries(data)
                return self._send_json({"ok": True, "table": saved})

            if path == "/api/industries/reset":
                return self._send_json({"ok": True, "table": reset_industries()})

            self.send_error(404)
        except ValueError as e:
            self._send_json({"error": str(e)}, 400)
        except Exception as e:  # noqa: BLE001
            self._send_json({"error": f"保存失败：{e}"}, 500)


def main():
    parser = argparse.ArgumentParser(description="清算价值分析台")
    parser.add_argument("--port", type=int, default=8765, help="监听端口，默认 8765")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址")
    args = parser.parse_args()

    ensure_industry_file()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"清算价值分析台已启动：http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

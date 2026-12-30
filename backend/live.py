"""YouBike 即時資料、15 分鐘預估與可靠度。

資料來源的優先順序：
1. 資料庫（GitHub Actions 尖峰每 15 分鐘寫入）：最新快照在 20 分鐘內就用它；預估與可靠度都由歷史計算。
2. 資料庫的快照太舊（離峰、假日）或沒有資料庫，但有 TDX 金鑰：有人看才抓，所有使用者共用 15 分鐘快取。
3. 快照模式：LIVE_MODE=snapshot（手動切換）、TDX 呼叫失敗、或沒有金鑰（開發模式）時，
   改讀資料庫裡最新一份快照；資料庫也沒有就讀 repo 裡的備援快照 youbike_snapshot.json。
"""
import json
import threading
import time
from datetime import datetime
from zoneinfo import ZoneInfo

from . import config, db, tdx

TAIPEI = ZoneInfo("Asia/Taipei")
_cache = {"data": {}, "time": None, "fetched": 0.0, "tdx_at": 0.0, "source": "none", "mode": "live", "error": None}
_lock = threading.Lock()
DB_FRESH_SEC = 20 * 60     # 資料庫快照超過這個時間就不算即時（排程只在平日尖峰跑）
SNAPSHOT_FILE = config.APP_DATA / "youbike_snapshot.json"   # preprocess/09 產生，跟著 repo 部署
# 只取網站用得到的欄位（$select），傳輸量比較小
BIKE_SELECT = "StationUID,ServiceStatus,AvailableRentBikes,AvailableReturnBikes,AvailableRentBikesDetail,UpdateTime"


def electric(r):
    """可借車數中的電輔車（AvailableRentBikesDetail.ElectricBikes）；沒有這個欄位回傳 None。"""
    d = r.get("AvailableRentBikesDetail")
    if isinstance(d, list):
        d = d[0] if d else None
    return d.get("ElectricBikes") if isinstance(d, dict) else None


def to_rows(rows):
    """TDX 回傳的清單 → {StationUID: {rent, rent_e, ret, status, update}}。"""
    # 欄位依 TDX Swagger（公共運輸-自行車 v2）：ServiceStatus 0＝停止營運、1＝正常營運、2＝暫停營運
    return {r["StationUID"]: {"rent": r.get("AvailableRentBikes"), "rent_e": electric(r), "ret": r.get("AvailableReturnBikes"),
                              "status": r.get("ServiceStatus"), "update": r.get("UpdateTime")} for r in rows}


def _from_tdx():
    return to_rows(tdx.get_json(f"/v2/Bike/Availability/City/{config.CITY}", {"$select": BIKE_SELECT}))


def _from_file():
    """repo 裡的備援快照：{"time": ISO 時間, "stations": {StationUID: {...}}}。"""
    if not SNAPSHOT_FILE.exists():
        return {}, None
    j = json.loads(SNAPSHOT_FILE.read_text(encoding="utf-8"))
    return j["stations"], j["time"]


def _use_snapshot(reason):
    """切到快照模式：先用資料庫最新一份（不論多舊），資料庫沒有或連不上就用 repo 的備援快照。"""
    data, t, source = {}, None, "none"
    if db.enabled():
        try:
            data, t = _from_db()
            source = "snapshot-db"
        except Exception as e:
            reason += f"；資料庫也讀不到（{type(e).__name__}）"
    if not data:
        data, t = _from_file()
        source = "snapshot-file" if data else "none"
    _cache.update(data=data, time=t, source=source, mode="snapshot", error=reason)


def _from_db():
    rows = db.query("""
        select station_uid, rent, rent_e, ret, service_status, update_time, fetched_at
        from bike_snapshot where fetched_at = (select max(fetched_at) from bike_snapshot)""")
    data = {r[0]: {"rent": r[1], "rent_e": r[2], "ret": r[3], "status": r[4], "update": r[5].isoformat() if r[5] else None}
            for r in rows}
    return data, (rows[0][6].astimezone(TAIPEI).isoformat() if rows else None)


def latest():
    """回傳 {StationUID: {rent, ret, status, update}}，以及資料時間與來源。"""
    with _lock:
        now = time.time()
        if now - _cache["fetched"] < 60 and _cache["data"]:
            return _cache
        _cache["fetched"] = now
        if config.LIVE_MODE == "snapshot":
            _use_snapshot("快照模式（手動切換，不呼叫 TDX）")
            return _cache
        if db.enabled():
            try:
                data, t = _from_db()
                if t and now - datetime.fromisoformat(t).timestamp() < DB_FRESH_SEC:
                    _cache.update(data=data, time=t, source="database", mode="live", error=None)
                    return _cache
            except Exception:                        # 資料庫連不上：不影響直接向 TDX 抓
                pass
        try:
            if not tdx.has_key():
                _use_snapshot("開發模式（沒有 TDX 金鑰）")
                return _cache
            # TDX 的快取另外計時：手上已經是 15 分鐘內抓的 TDX 資料就不再呼叫
            if _cache["source"] != "tdx" or now - _cache["tdx_at"] > config.LIVE_CACHE_SEC:
                _cache.update(data=_from_tdx(), time=datetime.now(TAIPEI).isoformat(), source="tdx",
                              tdx_at=now, mode="live", error=None)
        except Exception as e:
            # 呼叫失敗（例如額度用完被停用）：手上的 TDX 資料還在 30 分鐘內就沿用，否則切到快照
            msg = f"TDX 無法取得（{type(e).__name__}）"
            if _cache["source"] == "tdx" and now - _cache["tdx_at"] < 30 * 60:
                _cache["error"] = msg + "，沿用上一份資料"
            else:
                _use_snapshot(msg + "，改用快照")
        return _cache


def lookup(uid):
    """給路徑分析用：查一個站此刻的可借、可還，以及預估與可靠度。"""
    row = latest()["data"].get(uid)
    if not row:
        return None
    if row["status"] is not None and row["status"] != 1:     # 暫停或停止營運：借不到也還不了
        row = {**row, "rent": 0, "rent_e": 0, "ret": 0}
    f = forecast(uid)
    if not f:
        return {**row, "rent_15": None, "ret_15": None, "fc_n": 0}
    est = lambda now, d: None if now is None else max(0, round(now + d))
    return {**row, "rent_15": est(row["rent"], f["rent"]), "ret_15": est(row["ret"], f["ret"]), "fc_n": f["n"]}


def forecast(uid):
    """15 分鐘後預估用的「平均變化」：資料庫裡過去 14 天、平日、和現在同一時段（±15 分鐘）的快照，
    每一筆和下一筆（相隔 10–20 分鐘）相減，取平均。例：可借 8 台、過去同時段平均每 15 分鐘少 3 台 → 預估 5 台。
    回傳 {rent, ret, n}；沒有資料庫或這個時段沒有樣本（例如非尖峰時段沒排程）回傳 None，前端就不顯示預測。"""
    if not db.enabled():
        return None
    rows = db.query("""
        with s as (
          select fetched_at, rent, ret,
                 lead(rent) over w as rent_next, lead(ret) over w as ret_next, lead(fetched_at) over w as t_next
          from bike_snapshot
          where station_uid = %s and fetched_at > now() - interval '14 days'
            and extract(isodow from fetched_at at time zone 'Asia/Taipei') <= 5
          window w as (order by fetched_at))
        select avg(rent_next - rent), avg(ret_next - ret), count(*) from s
        where t_next - fetched_at between interval '10 minutes' and interval '20 minutes'
          and abs(extract(epoch from (fetched_at at time zone 'Asia/Taipei')::time
                  - (now() at time zone 'Asia/Taipei')::time)) <= 15 * 60""", (uid,))
    rent, ret, n = rows[0] if rows else (None, None, 0)
    if not n:
        return None
    return {"rent": float(rent or 0), "ret": float(ret or 0), "n": n}


def reliability(borrow_uid, return_uid):
    """過去 14 天平日同一時段（±15 分鐘），借車站可借 ≥ 1 且還車站可還 ≥ 1 的比例。"""
    if not db.enabled():
        return None
    rows = db.query("""
        select avg(case when b.rent >= 1 and r.ret >= 1 then 1.0 else 0.0 end), count(*)
        from bike_snapshot b join bike_snapshot r on r.fetched_at = b.fetched_at
        where b.station_uid = %s and r.station_uid = %s and b.fetched_at > now() - interval '14 days'
          and extract(isodow from b.fetched_at at time zone 'Asia/Taipei') <= 5
          and abs(extract(epoch from (b.fetched_at at time zone 'Asia/Taipei')::time
                  - (now() at time zone 'Asia/Taipei')::time)) <= 15 * 60""", (borrow_uid, return_uid))
    share, n = rows[0]
    return {"share": float(share), "samples": n} if n else None

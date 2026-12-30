"""公車預估到站：使用者按了「查到站時間」才查那一站，結果快取 60 秒。

站牌來自 TDX `/v2/Bus/Stop/City/Taipei`（preprocess/08），同一個實體站牌在 TDX 會有好幾個 StopUID
（不同路線、方向各一個），所以一次查這個站牌的全部 StopUID。
點數：呼叫次數＝使用者按的次數（扣掉 60 秒內的快取命中）。
"""
import re
import threading
import time

from . import config, tdx

_cache = {}
_lock = threading.Lock()
UID_RE = re.compile(r"^[A-Z]{3}[0-9A-Za-z]{1,20}$")   # 例：TPE10101
MAX_UIDS = 50          # 臺北最大的站牌（轉運站）有 45 個 StopUID


def parse_uids(text):
    """把「TPE1,TPE2」拆成清單；只接受 StopUID 格式，避免使用者輸入被接進 $filter。"""
    uids = [u.strip() for u in text.split(",") if u.strip()]
    if not uids or len(uids) > MAX_UIDS or not all(UID_RE.match(u) for u in uids):
        return []
    return uids


def eta(uids):
    key = tuple(sorted(uids))
    with _lock:
        hit = _cache.get(key)
        if hit and time.time() - hit["fetched"] < 60:
            return hit
    # uids 都已通過 UID_RE 檢查，才組進 OData 的 $filter
    flt = " or ".join(f"StopUID eq '{u}'" for u in key)
    rows = tdx.get_json(f"/v2/Bus/EstimatedTimeOfArrival/City/{config.CITY}",
                        {"$filter": flt, "$select": "StopUID,RouteName,Direction,EstimateTime,StopStatus"})
    best = {}                                   # 同一路線只留最快到站的一班
    for r in rows:
        if r.get("EstimateTime") is None:       # 沒有預估時間：尚未發車、末班已過等，不列出
            continue
        name = (r.get("RouteName") or {}).get("Zh_tw", "?")
        m = round(r["EstimateTime"] / 60)
        best[name] = min(m, best.get(name, m))
    arrivals = sorted(({"route": k, "minutes": v} for k, v in best.items()), key=lambda a: a["minutes"])[:10]
    result = {"stop_uid": ",".join(key), "arrivals": arrivals, "fetched": time.time()}
    with _lock:
        _cache[key] = result
    return result

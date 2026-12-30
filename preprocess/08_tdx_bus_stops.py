"""第 8 步：把 App 的公車站牌從 OSM 換成 TDX 站牌（有 StopUID，才能查預估到站）。

呼叫一次 TDX `/v2/Bus/Stop/City/Taipei`（金鑰從 .env 讀，不印出）。
同一個實體站牌在 TDX 有好幾個 StopUID（每條路線、每個方向各一個），依 StationID 合併成一個站牌，
StopUID 用逗號串起來；使用者按「查到站時間」時一次查這個站牌的全部路線。
只改 app/v3_data.json 的 "stops"，機車路網不用重跑（第 4 步很花時間）。
原始回應存到 work/tdx/bus_stops_Taipei.json（不上傳）。
"""
import json
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import settings as S
from backend import tdx

sys.stdout.reconfigure(encoding="utf-8")
MARGIN = 0.01        # 研究範圍外再留約 1 km：範圍邊緣的車站也找得到附近的站牌
MAX_UIDS = 50        # 和 backend/bus.py 一致（臺北最多 45 個）

path = f"/v2/Bus/Stop/City/{S.TDX_CITY}"
raw = S.WORK / "tdx" / f"bus_stops_{S.TDX_CITY}.json"
if raw.exists() and "--refresh" not in sys.argv:     # 已下載過就沿用，不再花點數；要重抓加 --refresh
    rows = json.loads(raw.read_text(encoding="utf-8"))
    print(f"沿用 {raw.name}：{len(rows)} 筆")
else:
    if not tdx.has_key():
        raise SystemExit("沒有 TDX 金鑰：請在專案根目錄的 .env 填 TDX_CLIENT_ID、TDX_CLIENT_SECRET")
    rows = tdx.get_json(path, {"$select": "StopUID,StopName,StopPosition,StationID"})
    print(f"{path}：{len(rows)} 筆，解壓後 {tdx.call_log[-1]['bytes'] / 1e6:.2f} MB")
    raw.parent.mkdir(parents=True, exist_ok=True)
    raw.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")

s, w, n, e = S.BBOX
groups = defaultdict(list)
for r in rows:
    p = r.get("StopPosition") or {}
    lat, lon = p.get("PositionLat"), p.get("PositionLon")
    if lat is None or lon is None or not (s - MARGIN <= lat <= n + MARGIN and w - MARGIN <= lon <= e + MARGIN):
        continue
    name = (r.get("StopName") or {}).get("Zh_tw", "未命名站牌")
    # StationID 是實體站牌；沒有的話用「站名＋座標（約 10 m）」合併
    key = r.get("StationID") or f"{name}|{round(lat, 4)}|{round(lon, 4)}"
    groups[key].append((r["StopUID"], name, lat, lon))

stops = []
for g in groups.values():
    uids = sorted({u for u, *_ in g})[:MAX_UIDS]
    stops.append({"name": g[0][1], "lat": round(sum(x[2] for x in g) / len(g), 6),
                  "lon": round(sum(x[3] for x in g) / len(g), 6), "uid": ",".join(uids)})
print(f"範圍內 StopUID：{sum(len(g) for g in groups.values())}，合併成實體站牌：{len(stops)}")

f = S.APP / "v3_data.json"
v3 = json.loads(f.read_text(encoding="utf-8"))
print("原本的 OSM 站牌：", len(v3["stops"]))
v3["stops"] = stops
f.write_text(json.dumps(v3, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
print("輸出：", f)

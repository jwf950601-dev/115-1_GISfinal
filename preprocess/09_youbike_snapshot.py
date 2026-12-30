"""第 9 步：備援快照。呼叫一次 TDX YouBike 即時車位，存成 app/youbike_snapshot.json，跟著 repo 部署。

用途：快照模式（LIVE_MODE=snapshot）、TDX 被停用、開發時沒有金鑰，而且資料庫也讀不到時，網站改讀這份。
這份資料不會自動更新；網站頂端會標示「快照模式」與這份的資料時間。
"""
import json
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import settings as S
from backend import live, tdx

sys.stdout.reconfigure(encoding="utf-8")
if not tdx.has_key():
    raise SystemExit("沒有 TDX 金鑰：請在專案根目錄的 .env 填 TDX_CLIENT_ID、TDX_CLIENT_SECRET")

now = datetime.now(ZoneInfo("Asia/Taipei"))
rows = tdx.get_json(f"/v2/Bike/Availability/City/{S.TDX_CITY}", {"$select": live.BIKE_SELECT})
stations = live.to_rows(rows)
out = S.APP / "youbike_snapshot.json"
out.write_text(json.dumps({"time": now.isoformat(timespec="seconds"), "stations": stations},
                          ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
print(f"{now:%Y-%m-%d %H:%M}：{len(stations)} 站，解壓後 {tdx.call_log[-1]['bytes'] / 1e6:.2f} MB → {out}"
      f"（{out.stat().st_size / 1e3:.0f} KB）")

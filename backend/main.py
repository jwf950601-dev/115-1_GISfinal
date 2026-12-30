"""FastAPI 主程式：API 與前端網頁都由這個服務提供。

本機啟動：uvicorn backend.main:app --reload，然後開 http://127.0.0.1:8000
"""
import json
import threading
from contextlib import asynccontextmanager

import requests
from fastapi import FastAPI, HTTPException, Query
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import bus, config, geocode, live, routing, safety, tdx, weather


def _warm_up():
    """啟動後在背景先讀好路網、慢行與事故資料（第一次查詢原本要多等好幾秒）。只讀本機檔案，不呼叫 TDX。"""
    try:
        routing.data()
        safety.data()
    except Exception as e:   # 預熱失敗不影響服務，第一次查詢時會再讀一次
        print("預熱失敗：", type(e).__name__, e)


@asynccontextmanager
async def lifespan(_app):
    threading.Thread(target=_warm_up, daemon=True).start()   # 放背景，不擋住啟動與健康檢查
    yield


app = FastAPI(title="Last Mile 綠行臺北 API", lifespan=lifespan)


class Point(BaseModel):
    lat: float
    lon: float
    label: str = ""


class TripRequest(BaseModel):
    points: list[Point] = Field(min_length=2, max_length=5)   # 出發地、最多 3 個中繼站、目的地
    choices: dict[str, str] = {}                              # 例：{"0a": "bike", "0b": "bus"}
    rain: bool | None = None                                  # None＝依即時雨量自動判斷


@app.get("/api/health")
def health():
    return {"ok": True, "tdx_key": tdx.has_key(), "database": bool(config.DATABASE_URL), "live_mode": config.LIVE_MODE}


@app.get("/api/geocode")
def api_geocode(q: str = Query(min_length=2, max_length=100)):
    """備用：前端已改成瀏覽器直接查 Nominatim（Render 的 IP 會被擋），這支留給本機測試。"""
    try:
        hit = geocode.geocode(q.strip())
    except requests.RequestException as e:
        code = getattr(e.response, "status_code", None) or type(e).__name__
        raise HTTPException(502, f"Nominatim 連線失敗（{code}），請改在地圖上點選位置")
    if hit is None:
        raise HTTPException(404, "找不到這個地址，請改在地圖上點選位置")
    if not routing.in_area(hit["lat"], hit["lon"]):
        raise HTTPException(422, "這個位置不在研究範圍內")
    return hit                       # 地址只用來計算，不寫進資料庫、不記錄


@app.post("/api/trip")
def api_trip(req: TripRequest):
    pts = [p.model_dump() for p in req.points]
    rain = req.rain
    if rain is None:
        r = weather.rain_at(pts[0]["lat"], pts[0]["lon"])
        rain = bool(r and r["raining"])

    def info(uid):
        return live.lookup(uid)

    result = routing.trip(pts, req.choices, rain, info)
    for leg in result["legs"]:                       # 有 YouBike 的段落（選了或沒選）附上可靠度
        for end in ("first", "last"):
            m = leg.get(end)
            if not m:
                continue
            for b in [m, *m.get("alts", {}).values()]:
                if b["mode"] == "bike":
                    b["reliability"] = live.reliability(b["borrow"]["uid"], b["give"]["uid"])
    meta = live.latest()
    result["meta"] = {"rain": rain, "live_time": meta.get("time"), "live_source": meta.get("source"),
                      "live_mode": meta.get("mode"), "live_error": meta.get("error")}
    return result


@app.get("/api/live")
def api_live():
    """YouBike 資料的時間、來源與模式（頁面一打開就顯示；有人看才抓，全站共用快取）。"""
    meta = live.latest()
    return {"live_time": meta.get("time"), "live_source": meta.get("source"), "live_mode": meta.get("mode"),
            "live_error": meta.get("error"), "stations": len(meta.get("data") or {})}


@app.get("/api/weather")
def api_weather(lat: float, lon: float):
    return weather.rain_at(lat, lon) or {"rain_mm": None, "raining": False}


@app.get("/api/bus/eta")
def api_bus_eta(stop_uid: str = Query(min_length=3, max_length=400)):
    """使用者按了「查到站時間」才查；stop_uid 可以是同一站牌的多個 StopUID，以逗號分隔。"""
    if config.LIVE_MODE == "snapshot":
        raise HTTPException(503, "快照模式：不查公車即時到站")
    if not tdx.has_key():
        raise HTTPException(503, "伺服器沒有設定 TDX 金鑰")
    uids = bus.parse_uids(stop_uid)
    if not uids:
        raise HTTPException(422, "站牌代碼格式不正確")
    try:
        return bus.eta(uids)
    except requests.RequestException as e:
        code = getattr(e.response, "status_code", None) or type(e).__name__
        raise HTTPException(502, f"TDX 查詢失敗（{code}）")


@app.get("/api/stations")
def api_stations():
    R = routing.data()["R"]
    f = config.APP_DATA / "metro_lines.json"               # 捷運路線（preprocess/07）
    lines = json.loads(f.read_text(encoding="utf-8")) if f.exists() else []
    return {"stations": R["stations"], "bbox": R["bbox"], "lines": lines}


@app.get("/api/layers")
def api_layers():
    """慢行路網（人行道、自行車道）與涉及行人／自行車的事故點，前端開圖層時才抓一次。"""
    return safety.layers()


# 前端網頁（放在最後，才不會蓋掉 /api 路徑）
app.mount("/", StaticFiles(directory=config.FRONTEND, html=True), name="frontend")

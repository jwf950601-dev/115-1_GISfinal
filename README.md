# Last Mile 綠行臺北

115-1 地理資訊系統運用程式 期末專題。

**網站：** https://lastmile-taipei.onrender.com （Render 免費方案，閒置後第一次開啟需等約 30–60 秒）

**研究問題：** 在通勤首末段，比較時間、碳排、沿線安全與慢行環境，大眾運輸是否比騎機車更值得？

設定出發地、目的地與中繼站，網站把大眾運輸拆成「首段 → 搭軌道 → 末段」，算出每一段的時間，並和騎機車比較；首末段可選走路、YouBike 或公車。

- **YouBike 借還車預測**：不論首末段選哪種方式，都直接顯示借車站「現在可借」、還車站「現在可還」、**15 分鐘後預測**與過去兩週的借還可靠度（見下方「預測怎麼算」）。
- **公車即時到站**：TDX 公車站牌；按「查公車到站時間」才查 TDX 預估到站。
- **慢行環境與安全**：走路與騎車的段落標出有幾成在人行道／自行車道上、沿線一年的行人或自行車事故；地圖可開「人行道與自行車道」「行人、自行車事故」圖層。
- **哪個比較值得（期末新增）**：時間、碳排、沿線事故三項，使用者用滑桿自己調權重，網站依權重算出大眾運輸與機車各幾分。

> **研究動機：** 臺北是全國大眾運輸市占率最高的城市，卻從 100 年的 43.5% 降到 113 年的 38.3%，私人機動運具仍占 37.0%（交通部 113 年民眾日常使用運具狀況調查）。軌道與 YouBike 已經很密，問題可能出在首末段：時間輸給機車，而且走路、騎車都不夠安全。本專題回答「首末段在哪裡接不上、差多少」，不證明「改善接駁就會少騎機車」。

## 架構

```
使用者 ──► 前端（frontend/，Leaflet + OSM 圖磚）──► 後端 API（backend/，FastAPI，Render）
            │                                     │  ├─ 路徑分析：查最短路徑樹、機車路網 Dijkstra
            └─► 地理編碼：瀏覽器直接查 Nominatim   │  └─ 公車到站：按了才查 TDX、快取 60 秒
                （Render 的 IP 會被擋；每秒 1 次、快取）
                                                  ▼
                       Supabase（PostgreSQL）◄── 抓取程式（fetcher/，GitHub Actions，cron-job.org 觸發）
                       尖峰快照歷史                 平日尖峰每 15 分鐘：TDX YouBike
```

**YouBike 資料從哪裡來（`backend/live.py`）：**

1. 平日尖峰：資料庫裡 20 分鐘內的快照（排程寫入）。
2. 其他時段：有人打開網站才向 TDX 抓（`$select` 只取用到的欄位、gzip），全站共用 15 分鐘快取。
3. **快照模式**：Render Environment 設 `LIVE_MODE=snapshot`，或 TDX 呼叫失敗（例如額度用完被停用）、沒有金鑰（開發模式）時，改讀資料庫最新一份快照；資料庫也讀不到就讀 repo 裡的備援快照 `01_Data/processed/app/youbike_snapshot.json`。網站頂端會標示「快照模式」與資料時間，公車預估到站停用。

**預測怎麼算（`live.forecast()`）：** 取這一站在資料庫裡過去 14 天、平日、和現在前後 15 分鐘內的快照，每一筆和下一筆（相隔 10–20 分鐘）相減取平均，得到「15 分鐘內平均增減幾台」，加到現在的車數上。例：現在可借 8 台、過去同時段平均每 15 分鐘少 3 台 → 預測約 5 台。非尖峰時段沒有快照，就不顯示預測。**可靠度（`live.reliability()`）** 是同樣時段裡「借車站可借 ≥ 1 且還車站可還 ≥ 1」的比例。

**權重比較怎麼算（`frontend/js/app.js` 的 `worth()`）：** 每一項越少越好，大眾運輸該項得分＝機車的值 ÷（兩者相加），依權重加權平均 × 100；機車＝100 − 大眾運輸。沿線事故：大眾運輸只算走路、騎車的首末段（行人、自行車事故），機車算整條路線 30 公尺內的全部事故。

## 資料夾

```
115-1_GISfinal/
├── README.md                  本說明
├── requirements.txt           Python 套件
├── render.yaml                Render 部署設定
├── .env.example               環境變數範本（複製成 .env 填金鑰；.env 不上傳）
├── .github/workflows/
│   └── fetch.yml              GitHub Actions：抓 YouBike 快照（由 cron-job.org 在平日尖峰觸發）
├── backend/                   後端（FastAPI）
│   ├── main.py                API 路由，並提供前端網頁
│   ├── config.py              城市、環境變數、速度與時間假設
│   ├── routing.py             最短路徑樹查詢、機車路徑、整趟行程、碳排
│   ├── safety.py              路線的人行道／自行車道比例、沿線事故；地圖圖層
│   ├── geocode.py             Nominatim 地址拆解與查詢
│   ├── live.py                YouBike 最新快照、15 分鐘預估、可靠度
│   ├── weather.py             氣象署雨量
│   ├── bus.py                 公車預估到站（按了才查）
│   ├── tdx.py                 TDX token 快取與呼叫紀錄
│   └── db.py                  資料庫連線
├── fetcher/
│   └── fetch_snapshot.py      寫入 YouBike 快照
├── frontend/                  前端網頁（index.html、css/、js/）
├── db/
│   └── schema.sql             資料表（在 Supabase SQL Editor 執行一次）
├── preprocess/                前處理（settings.py 設定城市與範圍，01～09 依序執行）
├── 01_Data/
│   ├── raw/                   原始資料（不上傳，只有 README 說明來源）
│   └── processed/app/         App 讀的前處理成果（route_data.json、v3_data.json、safety_data.json、metro_lines.json、youbike_snapshot.json 備援快照）
├── 02_Document/               文獻與課程文件（PDF 不上傳）
├── prototype/
│   └── lastmile_demo.html     純前端 demo（假資料，可直接用瀏覽器開）
└── tests/                     pytest 測試
```

## 本機執行

```bash
python -m venv .venv
.venv\Scripts\activate          # macOS／Linux：source .venv/bin/activate
pip install -r requirements.txt
copy .env.example .env          # 填入自己的金鑰；沒有金鑰也能跑，只是沒有即時資料
uvicorn backend.main:app --reload
# 開 http://127.0.0.1:8000
pytest
```

## 部署

1. **Supabase**：建立專案 → SQL Editor 貼上 `db/schema.sql` 執行 → 按「Connect」複製 **Connection pooler** 的連線字串（直接連線可能只支援 IPv6，GitHub Actions 與 Render 會連不上）。
2. **GitHub**：Settings → Secrets and variables → Actions，新增 `TDX_CLIENT_ID`、`TDX_CLIENT_SECRET`、`DATABASE_URL`。Actions 頁面可以手動執行 `fetch-snapshot` 測試一次。
3. **定時觸發（cron-job.org）**：GitHub 內建排程實測會延遲數小時、一天只跑一次，所以改由 cron-job.org 準時呼叫 `POST https://api.github.com/repos/<帳號>/<repo>/actions/workflows/fetch.yml/dispatches`（body `{"ref":"main"}`），crontab `*/15 7-9,17-19 * * 1-5`、時區 Asia/Taipei。Header `Authorization: Bearer <權杖>` 用 fine-grained token，只開這個 repo 的 Actions：Read and write；權杖只存在 cron-job.org，不放進專案。
4. **Render**：New → Blueprint，選這個 repo（讀 `render.yaml`）→ 在 Environment 填入同樣三個值。
5. **自訂網域（選用）**：GitHub Student Developer Pack 的免費網域 → Render 的 Settings → Custom Domains。

## 金鑰與點數

- 金鑰只放在 `.env`（本機）、GitHub Secrets、Render Environment，**不寫進程式碼、不 commit**。
- **點數估算（TDX 會員中心實測，12/1–12/29 共 21 個平日）：**

  | 呼叫來源 | 次數 | 每次傳輸 | 點數 |
  |---|---|---|---|
  | 排程快照（cron-job.org → GitHub Actions） | 平日 6 小時 × 每小時 4 次 = **每天 24 次**，21 天共 504 次，全部準時 | 約 33 KB（gzip＋`$select`） | 每天約 **0.021 點**，每月（22 個平日）約 **0.46 點** |
  | 網站瀏覽（YouBike 即時） | 有人看才抓、全站共用 15 分鐘快取，每天最多 96 次 | 約 33 KB | 最多約 0.08 點／天 |
  | 公車預估到站 | 使用者按了才查，快取 60 秒 | 依站牌而定 | 很少 |

  點數取自 TDX 會員中心的每日用量；同一組金鑰也用在其他課程作業，所以會員中心總次數略高於上表。每次呼叫都記在 `api_log`。

## 資料來源與授權

TDX 運輸資料流通服務、中央氣象署開放資料平臺、內政部戶政司、內政部鄉鎮市區界、臺北市資料大平臺：政府資料開放授權條款。
交通事故：內政部警政署「113 年傷亡道路交通事故資料」（政府資料開放平臺 172969）。碳排：臺北捷運、臺鐵、台灣高鐵公開的旅客運輸碳足跡；交通部運輸研究所（2014）機車與市區公車實測排放。
路網、人行道、自行車道與公車站牌位置、地址查詢：© OpenStreetMap contributors（ODbL）、Nominatim。
詳細清單見 `01_Data/raw/README.md`。

## 已知限制

- 軌道車上時間用車站直線距離估計，公車搭乘時間用站牌直線距離估計；正式版改用 TDX 時刻表與路線站序。
- 機車速度依道路等級假設，沒有號誌；自行車路網沒有考慮單行道。
- 示範地點以外的地址查詢依賴 Nominatim；完整中文門牌用自由文字常找不到，所以先拆成「區、路、號」做結構化查詢，仍可能只定位到路。
- 研究範圍目前是臺北市中心（`preprocess/settings.py` 的 `BBOX`）。
- 人行道、自行車道用 OSM，標註可能不完整；「在設施上」是用路線離設施 12 公尺內判斷，不是逐路段比對。
- 事故是點位計數，沒有除以行人或騎車流量，不能直接解讀成「危險程度」。權重比較裡的「沿線事故」是粗略的暴露指標：機車計入全部事故，大眾運輸只計入行人與自行車事故，不是事故率。
- 15 分鐘後預測只用過去 14 個平日的尖峰快照取平均變化；非尖峰時段沒有快照，無法預測。
- 地圖上的軌道段、公車段是上下車站之間的直線示意，不是實際路線。
- 碳排：機車 164、公車 85 g／人公里取自運研所（2014）臺北市實測。捷運、臺鐵、高鐵係數含生命週期、機車只算排氣管，比較對機車有利，所以「改搭大眾運輸少排多少」是保守估計。

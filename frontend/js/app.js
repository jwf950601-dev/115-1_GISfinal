// Last Mile 綠行臺北：前端。所有計算都在後端（/api/...），這裡只負責輸入、顯示與地圖。
const $ = id => document.getElementById(id);
const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const NAME = { walk: "走路", bike: "YouBike", bus: "公車" };
const WALK = 80;   // 公尺／分鐘，和後端 config 一致

const state = { pts: [null, null], active: 0, choices: {}, trip: null, msg: "", busy: false };

// ---------- 地圖 ----------
const map = L.map("map", { zoomControl: true }).setView([25.045, 121.54], 13);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(map);
const lineLayer = L.layerGroup().addTo(map);       // 捷運路線（在車站點底下）
const stationLayer = L.layerGroup().addTo(map);
const layer = L.layerGroup().addTo(map);

// 慢行路網與事故圖層：勾選時才向後端要資料（約 1.7 MB，只抓一次）
const canvas = L.canvas({ padding: 0.3 });
const slowLayer = L.layerGroup(), crashLayer = L.layerGroup();
let layersLoaded = null;
function loadLayers() {
  layersLoaded ??= api("/api/layers").then(d => {
    for (const line of d.walk) L.polyline(line, { renderer: canvas, color: css("--walk"), weight: 1.5, opacity: 0.55, interactive: false }).addTo(slowLayer);
    for (const line of d.cycle) L.polyline(line, { renderer: canvas, color: css("--bike"), weight: 3, opacity: 0.9, interactive: false }).addTo(slowLayer);
    for (const [lat, lon, f] of d.crash) L.circleMarker([lat, lon], { renderer: canvas, radius: f & 4 ? 5 : 3, stroke: false, fillColor: css("--short"), fillOpacity: f & 4 ? 0.95 : 0.55 })
      .bindTooltip(`${d.year} 年${f & 4 ? " A1（死亡）" : ""}：${[f & 1 ? "行人" : "", f & 2 ? "自行車" : ""].filter(Boolean).join("、")}事故`).addTo(crashLayer);
  }).catch(e => { layersLoaded = null; state.msg = `圖層讀取失敗：${e.message}`; renderPanel(); });
  return layersLoaded;
}
// 手機螢幕窄，圖層選單收成一個按鈕，不然會蓋住半張地圖
L.control.layers(null, { "人行道（藍）與自行車道（綠）": slowLayer, "行人、自行車事故（紅）": crashLayer }, { collapsed: matchMedia("(max-width: 600px)").matches, position: "topright" }).addTo(map);
map.on("overlayadd", loadLayers);

async function api(path, options) {
  const r = await fetch(path, options);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.detail || `伺服器錯誤（${r.status}）`);
  return j;
}

// ---------- 地址查詢：瀏覽器直接呼叫 Nominatim ----------
// Render 等雲端主機的 IP 常被 Nominatim 擋，所以不經過後端；地址也因此不會送到本網站的伺服器。
// 規則同 backend/geocode.py：門牌先拆成「區、路、號」做結構化查詢，找不到退到只查路名，不像地址就當地標查。
// Nominatim 規定每秒最多 1 次、要快取、不可做自動完成（所以只在按 Enter 時查）。
const ADDRESS = /(\S+?區)?(\S+?(?:路|街|大道)(?:\S+?段)?(?:\d+巷)?(?:\d+弄)?)(\d+)號/;
const geoCache = new Map();
let bbox = null, lastGeo = 0;
async function nominatim(params) {
  const wait = 1000 - (Date.now() - lastGeo);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastGeo = Date.now();
  const u = new URL("https://nominatim.openstreetmap.org/search");
  const box = bbox ? { viewbox: `${bbox[1]},${bbox[2]},${bbox[3]},${bbox[0]}`, bounded: 1 } : {};   // 只找研究範圍內
  for (const [k, v] of Object.entries({ format: "jsonv2", limit: 1, countrycodes: "tw", "accept-language": "zh-TW", ...box, ...params })) u.searchParams.set(k, v);
  const r = await fetch(u);
  if (!r.ok) throw new Error(`地址查詢服務暫時無法使用（${r.status}），請改在地圖上選點`);
  return r.json();
}
async function geocode(q) {
  if (geoCache.has(q)) return geoCache.get(q);
  const m = q.replace(/\s/g, "").match(ADDRESS);
  let hit = null, level = "place";
  if (m) {
    const [, , road, no] = m;
    [hit] = await nominatim({ street: `${no} ${road}`, city: "臺北市" }); level = "address";
    if (!hit) { [hit] = await nominatim({ street: road, city: "臺北市" }); level = "road"; }
    if (!hit && /巷|弄/.test(road)) [hit] = await nominatim({ street: road.replace(/\d+巷.*$/, ""), city: "臺北市" });   // 巷弄找不到就查主要道路
  }
  if (!hit) { [hit] = await nominatim({ q }); level = "place"; }
  if (!hit) throw new Error("研究範圍內找不到這個地址或地標，請換個寫法，或在地圖上選點");
  const out = { lat: +hit.lat, lon: +hit.lon, level };
  geoCache.set(q, out);
  return out;
}

async function loadStations() {
  const d = await api("/api/stations");
  const stations = d.stations;
  bbox = d.bbox;
  map.fitBounds([[bbox[0], bbox[1]], [bbox[2], bbox[3]]]);
  // 捷運各線用官方路線色；線段是車站之間的直線（示意）
  for (const l of d.lines || []) L.polyline(l.coords, { color: l.color, weight: 4, opacity: 0.75, interactive: false }).addTo(lineLayer);
  for (const s of stations) {
    L.circleMarker([s.lat, s.lon], { radius: 4.5, color: css("--ink"), weight: 2, fillColor: "#fff", fillOpacity: 1 })
      .bindTooltip(`${s.name}（${s.sys.join("、")}）`, { direction: "top" }).addTo(stationLayer);
  }
}

// ---------- 下雨效果：雨絲集中在四周，中間清楚 ----------
const mapbox = document.querySelector(".mapbox");
const blur = Object.assign(document.createElement("div"), { className: "rain-blur" });
const cv = Object.assign(document.createElement("canvas"), { className: "rain-canvas" });
mapbox.append(blur, cv);
let raf = null;
function setRain(on) {
  document.body.classList.toggle("raining", on);
  mapbox.classList.toggle("raining", on);
  cancelAnimationFrame(raf);
  const r = cv.getBoundingClientRect(), k = devicePixelRatio;
  cv.width = r.width * k; cv.height = r.height * k;
  const ctx = cv.getContext("2d"), W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  if (!on) return;
  const drops = Array.from({ length: 220 }, () => ({ x: Math.random() * W, y: Math.random() * H, l: (10 + Math.random() * 14) * k, v: (9 + Math.random() * 7) * k }));
  const paint = () => {
    ctx.clearRect(0, 0, W, H);
    ctx.strokeStyle = css("--drop"); ctx.lineWidth = 1.2 * k; ctx.beginPath();
    for (const d of drops) { ctx.moveTo(d.x, d.y); ctx.lineTo(d.x - d.l * 0.25, d.y + d.l); }
    ctx.stroke();
    const g = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.18, W / 2, H / 2, Math.max(W, H) * 0.62);
    g.addColorStop(0, "rgba(0,0,0,0.08)"); g.addColorStop(1, "rgba(0,0,0,1)");
    ctx.globalCompositeOperation = "destination-in"; ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = "source-over";
  };
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return paint();
  const step = () => {
    for (const d of drops) { d.y += d.v; d.x -= d.v * 0.25; if (d.y > H) { d.y = -d.l; d.x = Math.random() * (W + H * 0.25); } }
    paint(); raf = requestAnimationFrame(step);
  };
  step();
}

// ---------- 行程：輸入 ----------
const role = k => k === 0 ? "o" : k === state.pts.length - 1 ? "d" : "w";
const pin = k => k === 0 ? "起" : k === state.pts.length - 1 ? "終" : String(k);
function pointsCard() {
  return `<section class="card"><h2>行程</h2>
    <ol class="pts">${state.pts.map((p, k) => `<li class="${k === state.active ? "active" : ""}">
      <span class="pin ${role(k)}">${pin(k)}</span>
      <input data-pt="${k}" enterkeyhint="search" value="${p ? p.label : ""}" placeholder="${k === 0 ? "出發地" : role(k) === "d" ? "目的地" : "中繼站"}：輸入地址或地標後按 Enter" aria-label="${k === 0 ? "出發地" : role(k) === "d" ? "目的地" : `中繼站 ${k}`}">
      <button type="button" class="mini" data-pick="${k}" aria-pressed="${k === state.active}">選點</button>
      ${role(k) === "w" ? `<button type="button" class="mini" data-del="${k}">刪除</button>` : ""}</li>`).join("")}</ol>
    <div class="rowbtns"><button type="button" class="btn ghost" id="addwp" ${state.pts.length >= 5 ? "disabled" : ""}>＋ 中繼站</button><button type="button" class="btn ghost" id="swap">起訖對調</button></div>
    ${state.msg ? `<p class="msg">${state.msg}</p>` : ""}${state.busy ? `<p class="small muted">計算中…</p>` : ""}</section>`;
}

// ---------- 行程：結果 ----------
const step = (cls, no, what, sub, t) => `<li><span class="no ${cls}">${no}</span><div><div class="what">${what}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div><span class="t num">${t || ""}</span></li>`;
// e：可借車中的電輔車數（只有借車端有）
const count = (v, f, unit, e) => v == null ? `<span class="muted">沒有即時資料</span>` :
  `<span class="cnt ${v ? "" : "zero"}">${unit === "台" ? "可借" : "可還"} ${v} ${unit}</span>${e != null ? `其中電輔 ${e} 台 · ` : ""}${f != null ? `15 分鐘後約 ${f} ${unit}` : ""}`;
// 這段路有幾成在人行道／自行車道上、沿線 30 公尺內一年有幾件相關事故
const slowText = s => !s ? "" : ` · ${s.label} ${Math.round(s.share * 100)}% · <span class="${s.crashes ? "warn" : ""}">沿線 ${s.year} 年${s.label === "人行道" ? "行人" : "自行車"}事故 ${s.crashes} 件</span>`;
function mileSteps(m, roleName, stationName, placeName) {
  const to = roleName === "first" ? `<b>${stationName}</b>站` : placeName;
  if (m.mode === "walk") return [["walk", `走路到${to}`, `${Math.round(m.dist)} m${slowText(m.slow)}`, `${Math.round(m.mins)} 分`]];
  if (m.mode === "bike") {
    return [
      // 預測與可靠度已在左欄「YouBike 借還車預測」大字顯示，這裡只放現在的車數，避免重複
      ["walk", `走到 <b>${m.borrow.name}</b> 借車`, count(m.borrow.rent, null, "台"), `${Math.round(m.walk_before / WALK)} 分`],
      ["bike", `騎到 <b>${m.give.name}</b> 還車`, `${count(m.give.ret, null, "格")} · ${(m.ride / 1000).toFixed(1)} km${slowText(m.slow)}`, `${Math.round(m.ride / 250 + 2)} 分`],
      ["walk", `走路到${to}`, `${Math.round(m.walk_after)} m`, `${Math.round(m.walk_after / WALK)} 分`],
    ];
  }
  const eta = etaBtn(m.board);
  return [
    ["walk", `走到公車站 <b>${m.board.name}</b>`, "", ""],
    ["bus", `搭公車到 <b>${m.alight.name}</b>`, eta, `${Math.round(m.ride)} 分`],
    ["walk", `走路到${to}`, "", ""],
  ];
}
const etaBtn = stop => stop.uid ? `<button class="btn" type="button" data-eta="${stop.uid}">查公車到站時間</button>` : `<span class="muted">這個站牌沒有即時到站資料</span>`;
// 這一段怎麼走：走路／YouBike／公車三選一，按了就重算路線
function chooser(m, key, label) {
  return `<div class="chooser"><span class="small"><b>${label}</b></span><div class="seg">${Object.entries(m.options).map(([k, v]) =>
    `<button type="button" data-choice="${key}:${k}" aria-pressed="${k === m.mode}"><i class="sw" style="background:var(--${k})"></i>${NAME[k]} ${k === "bus" ? "≥" : ""}${Math.round(v)} 分</button>`).join("")}</div></div>`;
}
// 沒選公車時也列出公車站，可以直接查到站時間
function busHint(m) {
  const b = m.mode === "bus" ? null : busOf(m);
  return b ? `<p class="bus-hint small"><i class="sw" style="background:var(--bus)"></i>也可以搭公車：在 <b>${b.board.name}</b> 上車 ${etaBtn(b.board)}</p>` : "";
}
function legCard(l, n) {
  const name = p => (p.label || "選點").slice(0, 12);
  let h = `<section class="card"><div class="leghead"><h2>${n > 1 ? `第 ${l.k + 1} 段：` : "路線怎麼走："}${name(l.from)} → ${name(l.to)}</h2>
    <span class="small muted num">大眾運輸 ${Math.round(l.total || 0)} 分 · 機車 ${l.moto ? Math.round(l.moto.mins) : "—"} 分</span></div>`;
  if (l.error) return h + `<p>${l.error}</p></section>`;
  if (l.direct) return h + `<ol class="steps">${step("walk", 1, `兩地很近，直接走路到${name(l.to)}`, `約 ${Math.round(l.dist)} m`, `${Math.round(l.total)} 分`)}</ol></section>`;
  let no = 0;
  const list = rows => rows.map(r => step(r[0], ++no, r[1], r[2], r[3])).join("");
  return h + `${chooser(l.first, `${l.k}a`, `① 到 ${l.rail.from} 站`)}<ol class="steps">${list(mileSteps(l.first, "first", l.rail.from, name(l.from)))}</ol>${busHint(l.first)}
    <div class="chooser"><span class="small"><b>② 搭軌道</b></span></div>
    <ol class="steps">${list([["rail", `搭${l.rail.sys}：<b>${l.rail.from}</b> → <b>${l.rail.to}</b>`, `等 ${l.rail.wait} 分 · 車上約 ${Math.round(l.rail.ride)} 分${l.rail.transfer ? ` · 轉乘 ${l.rail.transfer} 分` : ""}`, `${Math.round(l.rail.mins)} 分`]])}</ol>
    ${chooser(l.last, `${l.k}b`, `③ ${l.rail.to} 站出站後`)}<ol class="steps">${list(mileSteps(l.last, "last", l.rail.to, name(l.to)))}</ol>${busHint(l.last)}</section>`;
}
// ---------- YouBike 借還車與 15 分鐘後預測：放在左欄行程下面 ----------
// 不管這段選了走路還是 YouBike 都直接顯示（後端在 alts.bike 附上沒選的 YouBike 方案）
const bikeOf = m => m.mode === "bike" ? m : m.alts && m.alts.bike;
const busOf = m => m.mode === "bus" ? m : m.alts && m.alts.bus;
function ybStat(kind, name, v, f, unit, e) {
  const low = n => n === 0 ? "zero" : n <= 2 ? "low" : "";
  const now = v == null ? `<b class="big muted">—</b>` : `<b class="big num ${low(v)}">${v}<small>${unit}</small></b>`;
  const soon = f == null || v == null ? `<span class="small muted">這個時段沒有歷史資料，無法預測</span>`
    : `<span class="fc">15 分後 <b class="num ${low(f)}">${f}</b>${unit} ${f > v ? "↑" : f < v ? "↓" : "→"}</span>${f <= 2 ? `<span class="small warn">可能${unit === "台" ? "借不到" : "還不了"}</span>` : ""}`;
  return `<div class="yb-stat"><span class="small muted">${kind}</span><span class="yb-name" title="${name}">${name}</span>
    <span class="small muted">現在</span>${now}${e ? `<span class="small muted">電輔 ${e} 台</span>` : ""}${soon}</div>`;
}
function ybCard(t) {
  const rows = [];
  for (const l of t.legs) {
    if (l.error || l.direct) continue;
    for (const [m, key, where] of [[l.first, `${l.k}a`, "出發"], [l.last, `${l.k}b`, "抵達"]]) {
      const b = bikeOf(m);
      if (!b) continue;
      const pre = t.legs.length > 1 ? `第 ${l.k + 1} 段` : "";
      // 這段如果沒選 YouBike，要寫清楚「目前是走路／公車」，按鈕才看得懂是「換成騎 YouBike」
      const used = m.mode === "bike";
      const trip = where === "出發" ? `騎 YouBike 到 ${b.station} 站` : `從 ${b.station} 站騎 YouBike`;
      const head = used ? `${pre}${where}：${trip}（約 ${Math.round(b.mins)} 分）` : `${pre}${where}：目前是${NAME[m.mode]}（約 ${Math.round(m.mins)} 分）`;
      // 上面放預測，沒選 YouBike 時按鈕放在最下面
      const tag = used ? `<span class="tag">路線使用中</span>` : "";
      const btn = used ? "" : `<button type="button" class="btn yb-switch" data-choice="${key}:bike">將路線改為 YouBike（約 ${Math.round(b.mins)} 分）</button>`;
      const rel = b.reliability ? `<p class="small">過去 14 個平日同時段，兩站都能借、能還的比例 <b class="num">${Math.round(b.reliability.share * 100)}%</b></p>` : "";
      rows.push(`<div class="yb-row ${used ? "" : "alt"}"><div class="yb-head"><b>${head}</b>${tag}</div>${used ? "" : `<p class="small muted">如果改騎 YouBike，這兩站現在的狀況：</p>`}
        <div class="yb-pair">${ybStat(where === "出發" ? "起點附近借車 · 可借" : `${b.station}站旁借車 · 可借`, b.borrow.name, b.borrow.rent, b.borrow.rent_15, "台", b.borrow.rent_e)}${ybStat(where === "出發" ? `${b.station}站旁還車 · 可還` : "終點附近還車 · 可還", b.give.name, b.give.ret, b.give.ret_15, "格")}</div>${rel}${btn}</div>`);
    }
  }
  if (!rows.length) return `<section class="card yb"><h2>YouBike 借還車預測</h2><p class="small muted">這趟的首末段都太近，或附近沒有 YouBike 站，建議走路。</p></section>`;
  return `<section class="card yb"><h2>YouBike 借還車預測</h2>${rows.join("")}
    <details class="how"><summary>預測怎麼算？</summary>
      <p class="small">平日尖峰（7–9 點、17–19 點）每 15 分鐘把全臺北 YouBike 站的車數存進資料庫（Supabase）。查詢時，取這一站<b>過去 14 個平日、和現在前後 15 分鐘內</b>的紀錄，把每一筆和 15 分鐘後的下一筆相減，算出「平均會增減幾台」，再加到現在的車數上。</p>
      <p class="small">例：現在可借 8 台，過去同時段平均每 15 分鐘少 3 台 → 預測 15 分後約 5 台。非尖峰時段沒有紀錄，就不顯示預測。這是平均趨勢，不是保證。</p>
    </details></section>`;
}
function summaryCard(t) {
  const max = Math.max(t.total, t.moto) || 1, diff = t.total - t.moto;
  return `<section class="card"><h2>時間與碳排</h2>${t.meta.rain ? `<p class="rainbox">正在下雨，首末段預設改搭公車。</p>` : ""}
    <div class="cb"><span>大眾運輸</span><div class="track"><i style="width:${t.mile / max * 100}%;background:var(--walk)"></i><i style="width:${t.ride / max * 100}%;background:var(--rail)"></i></div><b class="num">${Math.round(t.total)} 分</b></div>
    <div class="cb"><span>騎機車</span><div class="track"><i style="width:${t.moto / max * 100}%;background:var(--moto)"></i></div><b class="num">${Math.round(t.moto)} 分</b></div>
    <p class="small"><i class="sw" style="background:var(--walk)"></i>首末段　<i class="sw" style="background:var(--rail)"></i>等車與搭車</p>
    <p>大眾運輸比機車${diff > 0 ? "慢" : "快"} <b class="num">${Math.abs(Math.round(diff))}</b> 分鐘，其中首末段共 <b class="num">${Math.round(t.mile)}</b> 分，佔 <b class="num">${Math.round(t.mile / t.total * 100)}%</b>。</p>
    ${carbonText(t.carbon)}</section>`;
}
// ---------- 哪個比較值得：使用者自己調權重 ----------
// 每一項都是「越少越好」，大眾運輸的得分＝機車的值 ÷（兩者相加）：兩邊一樣是 0.5，大眾運輸只有機車一半就是 0.67。
// 總分＝各項得分依權重加權平均 × 100；機車總分＝100 − 大眾運輸。
const CRITERIA = [
  { key: "time", name: "時間", unit: "分", get: t => [t.total, t.moto] },
  { key: "co2", name: "碳排", unit: "g", get: t => [t.carbon.transit_g, t.carbon.moto_g] },
  { key: "safe", name: "沿線事故", unit: "件", get: t => [t.safety.transit_crashes, t.safety.moto_crashes] },
];
const PRESETS = { 平均: { time: 1, co2: 1, safe: 1 }, 重視時間: { time: 4, co2: 1, safe: 1 }, 重視減碳: { time: 1, co2: 4, safe: 1 }, 重視安全: { time: 1, co2: 1, safe: 4 } };
state.w = (() => { try { return { ...PRESETS.平均, ...JSON.parse(localStorage.getItem("lastmile-weights") || "{}") }; } catch { return { ...PRESETS.平均 }; } })();
function worth(t) {
  const rows = CRITERIA.map(c => {
    const [a, b] = c.get(t);
    return { ...c, a: Math.round(a), b: Math.round(b), s: a + b > 0 ? b / (a + b) : 0.5 };
  });
  const sw = rows.reduce((s, r) => s + state.w[r.key], 0);
  const score = sw ? Math.round(rows.reduce((s, r) => s + state.w[r.key] * r.s, 0) / sw * 100) : 50;
  return { rows, score };
}
function worthHtml(t) {
  const { rows, score } = worth(t);
  const verdict = score > 50 ? "大眾運輸比較值得" : score < 50 ? "騎機車比較值得" : "兩者差不多";
  return `<div class="cb"><span>大眾運輸</span><div class="track"><i style="width:${score}%;background:var(--walk)"></i></div><b class="num">${score} 分</b></div>
    <div class="cb"><span>騎機車</span><div class="track"><i style="width:${100 - score}%;background:var(--moto)"></i></div><b class="num">${100 - score} 分</b></div>
    <p>依你的權重：<b>${verdict}</b></p>
    <p class="small">${rows.map(r => `${r.name}：大眾運輸 <b class="num">${r.a}</b>、機車 <b class="num">${r.b}</b> ${r.unit}`).join("　")}</p>`;
}
function weightCard(t) {
  if (!t.safety || !t.carbon) return "";
  return `<section class="card"><h2>哪個比較值得？</h2>
    <p class="small muted">拉動滑桿，設定你多在意這一項（0＝不在意，5＝很在意）。</p>
    <div class="chooser presets">${Object.keys(PRESETS).map(k => `<button type="button" data-preset="${k}">${k}</button>`).join("")}</div>
    ${CRITERIA.map(c => `<label class="wt"><span>${c.name}</span><input type="range" min="0" max="5" step="1" value="${state.w[c.key]}" data-w="${c.key}"><b class="num" id="wv-${c.key}">${state.w[c.key]}</b></label>`).join("")}
    <div id="worth">${worthHtml(t)}</div>
    <details class="how"><summary>分數怎麼算？</summary><p class="small">每一項越少越好，兩邊各占的比例依權重加總成 100 分。沿線事故：大眾運輸只算走路、騎車的首末段（行人、自行車事故），機車算整條路線 30 m 內的全部事故（${t.safety.year} 年 A1、A2），只是粗略比較，不是事故率；YouBike 借不借得到沒有算進分數。</p></details></section>`;
}
function bindWeights() {
  const save = () => { try { localStorage.setItem("lastmile-weights", JSON.stringify(state.w)); } catch { /* 無痕模式存不了，沒關係 */ } };
  const update = () => {
    for (const c of CRITERIA) { const i = document.querySelector(`[data-w="${c.key}"]`); if (i) i.value = state.w[c.key]; const v = $(`wv-${c.key}`); if (v) v.textContent = state.w[c.key]; }
    const box = $("worth"); if (box && state.trip) box.innerHTML = worthHtml(state.trip);
    save();
  };
  for (const i of document.querySelectorAll("[data-w]")) i.addEventListener("input", () => { state.w[i.dataset.w] = +i.value; update(); });
  for (const b of document.querySelectorAll("[data-preset]")) b.addEventListener("click", () => { state.w = { ...PRESETS[b.dataset.preset] }; update(); });
}
// 碳排：捷運係數含生命週期、機車只算排氣管，對機車有利，所以「少排」是保守估計
function carbonText(c) {
  if (!c) return "";
  const saved = c.saved_g > 0 ? `，改搭大眾運輸約少排 <b class="num">${c.saved_g}</b> g` : "";
  return `<p class="small">碳排：大眾運輸 <b class="num">${c.transit_g}</b> g、騎機車 <b class="num">${c.moto_g}</b> g CO₂e${saved}</p>
    <details class="how"><summary>碳排怎麼算？</summary><p class="small">保守估計：捷運含生命週期，機車只算排氣管${c.draft.length ? `；${c.draft.join("、")}為暫定係數` : ""}。係數見頁尾「慢行與安全」。</p></details>`;
}

// ---------- 畫面 ----------
function renderPanel() {
  // 行程｜YouBike 預測｜比較（時間碳排、權重）與路線怎麼走（含公車）：分三塊，由 CSS 決定排在哪
  const t = state.trip, ok = t && t.legs.every(l => !l.error);
  $("panel").innerHTML = pointsCard();
  $("yb").innerHTML = ok ? ybCard(t) : "";
  $("results").innerHTML = !t ? "" : (ok ? summaryCard(t) + weightCard(t) : "") + t.legs.map(l => legCard(l, t.legs.length)).join("");
  bind(); bindWeights();
}
function drawMap() {
  layer.clearLayers();
  // 有路線時把捷運線調淡，路線本身加一圈底色外框，兩者才分得開
  lineLayer.eachLayer(x => x.setStyle({ opacity: state.trip ? 0.3 : 0.75 }));
  // 全部用實線：虛線在底圖上很容易看不見；靠顏色分辨走路、YouBike、公車與機車
  const route = (pts, color, weight, opacity = 1) => {
    L.polyline(pts, { color: css("--surface"), weight: weight + 4, opacity: 0.9, interactive: false, lineCap: "round", lineJoin: "round" }).addTo(layer);
    L.polyline(pts, { color, weight, opacity, interactive: false, lineCap: "round", lineJoin: "round" }).addTo(layer);
  };
  const walkLine = pts => route(pts, css("--walk"), 4);     // 往返 YouBike 站、公車站的短程步行（直線示意）
  const ll = p => [p.lat, p.lon];
  const badge = (b, kind, v) => L.marker([b.lat, b.lon], { icon: L.divIcon({ className: "yb-icon", iconSize: [0, 0], html: `<span class="${v ? "" : "zero"}">${kind} ${v ?? "?"}</span>` }) }).addTo(layer);
  const drawMile = m => {
    const [from, to] = m.ends || [];
    if (m.mode === "walk") route(m.pts, css("--walk"), 6);
    if (m.mode === "bike") {
      if (from) walkLine([from, ll(m.borrow)]);
      route(m.pts, css("--bike"), 8);   // YouBike 段通常只有幾百公尺，畫粗一點才看得到
      if (to) walkLine([ll(m.give), to]);
      badge(m.borrow, "借", m.borrow.rent); badge(m.give, "還", m.give.ret);
    }
    if (m.mode === "bus") {
      if (from) walkLine([from, ll(m.board)]);
      route([ll(m.board), ll(m.alight)], css("--bus"), 6);
      if (to) walkLine([ll(m.alight), to]);
    }
  };
  if (state.trip) for (const l of state.trip.legs) {
    if (l.moto) route(l.moto.path, css("--moto"), 5, 0.85);   // 機車先畫、在最底層，和大眾運輸重疊時讓大眾運輸蓋在上面
    if (l.error) continue;
    if (l.direct) { walkLine([ll(l.from), ll(l.to)]); continue; }
    // 搭軌道：上車站 → 下車站（直線示意），把首段和末段接起來
    if (l.first.ends && l.last.ends) route([l.first.ends[1], l.last.ends[0]], css("--rail"), 7, 0.9);
    drawMile(l.first); drawMile(l.last);
  }
  state.pts.forEach((p, k) => p && L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "pt-icon", iconSize: [0, 0], html: `<span class="pin ${role(k)}">${pin(k)}</span>` }) }).bindTooltip(p.label).addTo(layer));
}
// 資料時間與來源；快照模式或 TDX 失敗時明白寫出來
const SOURCE = { tdx: "TDX 即時", database: "TDX，尖峰排程快照", "snapshot-db": "資料庫裡最新的快照", "snapshot-file": "備援快照", none: "沒有資料" };
function liveText(m) {
  const t = m.live_time ? `${m.live_time.slice(5, 10).replace("-", "/")} ${m.live_time.slice(11, 16)}` : "—";
  const src = SOURCE[m.live_source] || m.live_source;
  if (m.live_mode === "snapshot") return `快照模式 · YouBike 資料時間 ${t}（${src}）· ${m.live_error || ""}`;
  return `YouBike 資料時間 ${t}（${src}）${m.live_error ? ` · ${m.live_error}` : ""}`;
}
function render() {
  renderPanel(); drawMap();
  const m = (state.trip && state.trip.meta) || state.live;
  $("status").textContent = m ? liveText(m) : "";
  $("status").className = "status small" + (m && (m.live_mode === "snapshot" || m.live_error) ? " snap" : "");
  setRain(!!(m && m.rain));
}

async function compute() {
  if (state.pts.some(p => !p)) { state.trip = null; return render(); }
  state.busy = true; renderPanel();
  try {
    state.trip = await api("/api/trip", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ points: state.pts, choices: state.choices }) });
    state.msg = "";
  } catch (e) { state.msg = e.message; }
  state.busy = false; render();
  const pts = state.pts.map(p => [p.lat, p.lon]);
  if (state.trip) for (const l of state.trip.legs) if (l.moto) pts.push(...l.moto.path);
  map.fitBounds(L.latLngBounds(pts).pad(0.2), { maxZoom: 16 });
}
function setPoint(k, lat, lon, label) {
  state.pts[k] = { lat, lon, label: label || `地圖選點 ${lat.toFixed(4)}, ${lon.toFixed(4)}` };
  const next = state.pts.findIndex(p => !p);
  state.active = next >= 0 ? next : k;
  state.choices = {};
  compute();
}
function bind() {
  for (const inp of document.querySelectorAll("[data-pt]")) inp.addEventListener("keydown", async e => {
    if (e.key !== "Enter") return;
    const k = +inp.dataset.pt, q = inp.value.trim();
    if (q.length < 2) return;
    state.msg = "查詢中…"; renderPanel();
    try { const g = await geocode(q); state.msg = g.level === "road" ? "只定位到路，請在地圖上確認位置。" : ""; setPoint(k, g.lat, g.lon, q); }
    catch (err) { state.msg = err.message; renderPanel(); }
  });
  for (const b of document.querySelectorAll("[data-pick]")) b.addEventListener("click", () => { state.active = +b.dataset.pick; state.msg = "請在地圖上點位置"; renderPanel(); });
  for (const b of document.querySelectorAll("[data-del]")) b.addEventListener("click", () => { state.pts.splice(+b.dataset.del, 1); state.active = state.pts.length - 1; state.choices = {}; compute(); });
  const add = $("addwp"); if (add) add.addEventListener("click", () => { state.pts.splice(state.pts.length - 1, 0, null); state.active = state.pts.length - 2; state.trip = null; render(); });
  const swap = $("swap"); if (swap) swap.addEventListener("click", () => { state.pts.reverse(); state.choices = {}; compute(); });
  for (const b of document.querySelectorAll("[data-choice]")) b.addEventListener("click", () => { const [k, m] = b.dataset.choice.split(":"); state.choices[k] = m; compute(); });
  for (const b of document.querySelectorAll("[data-eta]")) b.addEventListener("click", async () => {
    b.textContent = "查詢中…";
    try { const r = await api(`/api/bus/eta?stop_uid=${encodeURIComponent(b.dataset.eta)}`); b.outerHTML = r.arrivals.map(a => `${a.route} ${a.minutes} 分`).join("　") || "目前沒有班次"; }
    catch (e) { b.outerHTML = `<span class="muted">${e.message}</span>`; }
  });
}

map.on("click", e => setPoint(state.active, e.latlng.lat, e.latlng.lng, ""));
window.addEventListener("resize", () => setRain(!!(state.trip && state.trip.meta.rain)));

loadStations().catch(e => { state.msg = `無法連到後端：${e.message}`; });
api("/api/live").then(d => { state.live = d; render(); }).catch(() => { $("status").textContent = "YouBike 資料暫時無法取得"; });
render();

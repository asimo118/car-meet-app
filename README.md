# 車聚雷達 Demo

即時位置＋方向、群組聊天、軌跡記錄與動畫回放。實驗性質，供 Demo 使用。

## 部署流程（GitHub → GHCR → Portainer）

```
git push main
  → GitHub Actions build image（amd64 + arm64）→ ghcr.io/asimo118/car-meet-app:latest
  → 更新 release 分支
  → Portainer 偵測 release 有新 commit → 重新拉 image、重新部署
```

### Portainer 設定（只需一次）
1. **Stacks → Add stack**，Name：`carmeet`
2. Build method：**Repository**
   - Repository URL：`https://github.com/asimo118/car-meet-app`
   - Repository reference：`refs/heads/release`
   - Compose path：`docker-compose.yml`
3. **GitOps updates / Automatic updates** 打開
   - Mechanism：Polling，間隔 `5m`（或用 Webhook）
   - 打開 **Re-pull image**（讓 `latest` 每次都重新拉）
4. Environment variables：照 `stack.env.example` 填入，至少改 `JWT_SECRET`
5. **Deploy the stack**
6. Containers → `carmeet-tunnel` → Logs，找 `https://xxxx.trycloudflare.com`

> 第一次 push 後要等 Actions 跑完（約 3–8 分鐘）才會有 `release` 分支和 image。
> 若 GHCR 的 package 是 private：到 GitHub → Packages → car-meet-app → Package settings 改成 Public，或在 Portainer → Registries 加入 ghcr.io（帳號＋有 `read:packages` 權限的 token）。

### HTTPS 設定（手機定位一定要 HTTPS）

| 方式 | 設定 | 網址 | 適合 |
|---|---|---|---|
| **Cloudflare 臨時網址**（預設） | 不用設定 | `carmeet-tunnel` Logs 裡的 `https://xxxx.trycloudflare.com` | 快速 Demo；重啟會換網址 |
| **Caddy＋區網 IP** | `SITE_ADDRESS=192.168.1.50` | `https://192.168.1.50` | 同一個 Wi-Fi 內測試 |
| **Caddy＋自有網域** | `SITE_ADDRESS=meet.example.com`，DNS A 記錄指向家裡 IP，路由器轉 80/443 到 Mac Mini | `https://meet.example.com` | 固定網址、正式憑證 |
| **Cloudflare 具名 Tunnel** | Compose path 改 `docker-compose.tunnel.yml`，填 `CF_TUNNEL_TOKEN` | `https://meet.<你的網域>` | 固定網址、不用開 port（推薦） |

**Caddy 區網自簽憑證**：手機第一次開會跳「連線不是私人連線」。要讓定位正常運作，請把 Caddy 根憑證裝進手機：
1. Portainer → Containers → `carmeet-caddy` → Console（sh）：`cat /data/caddy/pki/authorities/local/root.crt`
2. 存成 `caddy-root.crt` 傳到手機
3. iPhone：安裝描述檔 → 設定 → 一般 → 關於本機 → 憑證信任設定 → 打開「完全信任」
   Android：設定 → 安全性 → 加密與憑證 → 安裝憑證 → CA 憑證

- 80/443 被其他服務占用：改 `HTTP_PORT` / `HTTPS_PORT`，且 `SITE_ADDRESS` 要帶 port（如 `https://192.168.1.50:8443`），並把 port 對應改成同一個數字（`8443:8443`）。
- 自有網域用 Let's Encrypt 時，對外必須是 80/443。

### 本機從原始碼跑
```bash
cp .env.example .env
docker compose -f docker-compose.build.yml up -d --build
docker compose -f docker-compose.build.yml logs tunnel | grep trycloudflare
```

不用 Docker：
```bash
cd server && npm install && npm start      # http://localhost:3000
cloudflared tunnel --url http://localhost:3000
```

- trycloudflare 臨時網址在 tunnel 重啟後會變；要固定網址需改用具名 Cloudflare Tunnel＋自己的網域。
- 資料存在 volume（SQLite）；刪 stack 時勿勾刪除 volume。

## Demo 流程

1. 輸入暱稱、車款、車色 → 進入
2. 建立車聚（集合點預設為你目前的位置；選單 →「設定集合點」可點地圖修改）
3. 選單 →「加入模擬車輛」→ 6 台模擬車從 3–10 km 外駛向集合點，會自動發「出發了 / 塞車中 / 到了」
4. 按「開始分享位置」
5. 點標題 → 邀請 QR / 連結，給其他手機掃描加入
6. 聊天分頁：快捷訊息、文字、分享位置
7. 回放分頁：時間軸、1x–120x、跟隨指定車輛
8. 選單 →「結束活動」→ 停止所有分享

## 地圖顯示

- 車友以車輛圖示顯示（車色、朝向、暱稱、時速）；自己有藍色脈衝圈；超過 60 秒沒更新變灰；沒有方向資料時顯示圓形頭像。
- **貼路顯示**：地圖放大到 13 級以上時，位置會投影到地圖上實際畫出的道路（35 m 內，優先選與行進方向一致的路段），不會飄在路外。
- **模擬車輛**沿真實道路行駛：伺服器向 OSRM 取得路線（預設公共 demo 伺服器，每秒最多 1 次請求，僅適合 Demo）。取不到路線時退回直線模式。
  可改用自架 OSRM：設定 `OSRM_URL`。

## 監控模式（迷你 GCS）

借用無人機地面站（GCS）的概念，把每位車友的手機當成一台「載具」來監控：

- **監控分頁**：每台車一張遙測卡片：時速、航向（度＋方位）、高度、距集合點、訊號格數（依最後更新時間）
- **狀態**：行駛中／停車／已抵達（150 m 內）／訊號弱（15 秒未更新）／失聯（60 秒未更新），上方有統計
- **事件紀錄**：出發、抵達、訊號弱、失聯、恢復連線、落後領先車 3 km 以上；警示會跳通知＋提示音（🔔 可關）
- **HUD 儀表**：點地圖上的車或卡片 → 左上顯示大字時速、羅盤、高度、GPS 精度、訊號、距離、預估抵達、來源
  - 🎯 跟隨：地圖鎖定該車（拖曳地圖即解除）
  - **指定訊息**：「等你！」「到哪啦？」「慢慢來，注意安全」「我們先出發囉」「在集合點等你」「請回報狀況」或自訂；對方畫面跳出大字提醒＋震動＋提示音，同時顯示在聊天室（→ @暱稱）
- **桌機版**（寬度 ≥ 900px）：右側固定監控面板，適合主辦人用大螢幕看全場
- 手機靜止時每 10 秒補送心跳，避免被誤判失聯
- **抵達集合點**：150 m 內且幾乎靜止的車，一律停在集合點圖釘下方，依抵達順序排成停車格（回放也一樣）
- Demo 模擬車：第 3 台中途斷訊 75 秒，用來展示警示；`SIM_DIST_M`（預設 `3000-10000`）調整模擬車起點距離，Demo 想快點看到抵達可設 `500-1500`

## 開導航時背景定位（Traccar Client）

網頁切到背景就會停止定位。開 Google Maps / Apple Maps 導航時：

1. 手機安裝 Traccar Client（iOS / Android 免費）
2. 網站 ⚙️ 設定 →「產生 Token」
3. Traccar Client：
   - Server URL：`https://<你的網址>/ingest/osmand`
   - Device identifier：貼上 Token
   - 精度選高、間隔 3–5 秒，開啟服務
4. 只會寫入你「進行中且開啟分享」的車聚，活動外的位置直接丟棄。成員列表會顯示來源「背景」。

## Google 登入（選用）

1. Google Cloud Console → APIs & Services → Credentials → OAuth client ID（Web application）
2. Authorized JavaScript origins 加入你的網址（`https://...`）
3. `.env` 設定 `GOOGLE_CLIENT_ID=...`，重新 `docker compose up -d`
4. 登入頁會出現 Google 按鈕；`DEMO_LOGIN=false` 可關閉暱稱登入

trycloudflare 網址會變動，Google 登入建議搭配固定網域使用。

## API v1

Base：`/api/v1`，`Authorization: Bearer <token>`

| Method | Path | 說明 |
|---|---|---|
| GET | `/config` | 登入方式設定 |
| POST | `/auth/demo` | `{ nickname, car_model, car_color }` |
| POST | `/auth/google` | `{ id_token }` |
| GET/PATCH | `/me` | 個人資料 |
| GET/POST | `/me/ingest-tokens` | 背景上傳 Token |
| DELETE | `/me/ingest-tokens/{id}` | 撤銷 |
| POST/GET | `/events` | 建立 / 我的車聚 |
| POST | `/events/join` | `{ invite_code }` |
| GET/PATCH | `/events/{id}` | 詳情 / 修改（主辦） |
| POST | `/events/{id}/end` | 結束（主辦） |
| GET | `/events/{id}/members` | 成員＋最新位置 |
| PATCH | `/events/{id}/members/me` | `{ sharing }` |
| POST | `/events/{id}/positions` | `{ points: [{ ts, lat, lng, speed, heading, accuracy }] }`，最多 500 |
| GET | `/events/{id}/live` | 最新位置快照 |
| GET | `/events/{id}/tracks` | 回放軌跡 `[ts, lat, lng, heading, speed]` |
| GET/POST | `/events/{id}/messages` | 聊天 |
| POST/DELETE | `/events/{id}/sim` | Demo 模擬車輛 |
| GET/POST | `/ingest/osmand` | Traccar Client（OsmAnd 協定，query 或 JSON） |

Socket.IO：連線 `auth: { token }` → `emit('join', eventId, ack)`
事件：`positions`（每秒批次）、`message`、`member`、`presence`、`event`

## 架構

- `server/`：Node.js、Express、Socket.IO、SQLite（better-sqlite3）
- `public/`：Vue 3（免 build）、MapLibre GL、OpenFreeMap 圖磚（免 API key）
- 正式版規劃：PostGIS＋Redis＋Fastify，見專案的規劃文件

# binance-market-signal

新加坡（`ap-southeast-1`）阿里云 FC 自定义运行时。Node.js 24 / Debian 12，监听 `0.0.0.0:9000`，适配 0.35 vCPU、512 MB 内存、10 GB 临时磁盘。部署包没有运行时第三方依赖。

自动策略是已经锁定的纯价格日频规则 **Tight AND gate + H1_lo_25**，只交易 **Binance BTCUSDT 现货**（`https://api.binance.com` 的 BTCUSDT，不是 USDT-M 永续）。不再使用 15 分钟冻结 TCN、M1/M2、百炼或合约止盈止损。

每个 UTC 日 **00:01** 用前一日收盘时已经可知的特征决定目标权重，定时器在 **00:02:30 UTC** 触发。持仓是无杠杆的权益比例：BTC 权重 = `min(tight_pos, 1)`，其余为 USDT。信号公式里的波动率杠杆上限仍是 1.5，现货账户不能持有超过 100% 的 BTC，所以下单时另有 1.0 上限，不改信号本身。

没有收益承诺。研究样本外（2023-12-01 至 2026-11-29，单边 7 bps）大约年化 13.42%、夏普 0.895、最大回撤 13.29%、在场约 39.3%。这些数字只说明规则来源，不代表实盘会重复。

## 锁定规则

价格只用 UTC 日收盘。`rv[d]` 是该 UTC 日全部 1 分钟对数收益的平方和，不是成交量。特征在日 `t` 的 00:01 已知，只读取 `t` 之前的收盘和 `rv`。

- 动量：14 / 30 / 60 日对数收益再滞后一天，`sign(0) = 0`。
- 趋势分数 `s = max(mean(mom14, mom30, mom60), 0)`。
- HAR 波动预测：`(rv + 5 日均值 + 22 日均值) / 3`，再滞后一天，年化 `sqrt(har * 365)`。
- 原始权重 `s * min(0.25 / volf, 1.5)`。`volf` 不可用时按 0。
- 第一道 15% 死区得到 `h1_pos`。阈值是 `0.15 * max(|cur|, 0.25)`。
- 紧门控是 **AND**：`mom60 > 0` 且前收盘高于因果 MA200（窗口 200，`min_periods=100`）。否则目标为 0。
- 门控之后再跑同一套死区，得到 `tight_pos`。
- 少于 200 个完整 UTC 日，或任一交易日缺少 1 分钟 `rv` 时，状态是 `warmup`，目标为 0，不下单。

不使用成交量、主动买、RVOL、`fast_flatten`，也不把规则用到其他交易对。参数写死在 `src/locked-tight-gate.ts`，不能用环境变量改。

## 接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET / HEAD | `/trade/api/signal/health` | 版本检查，不访问币安 |
| POST | `/trade/api/signal/analyze` | 返回 BTCUSDT 现货的当日目标权重 |
| OPTIONS | 同上 | CORS 预检 |
| POST | `/invoke` | FC 定时器 `binance-market-analysis` |

CDN 去掉前缀后的 `/analyze` 和 `/health` 仍然可用。请求体只接受 `{"symbol":"BTCUSDT"}`；带上旧的 `style` 会被忽略。响应 `schemaVersion` 为 5，包含 `lockedDecision`（`targetPos`、`executeWeight`、`gateOn`、`h1Pos`、`volf`、`moms`、`fillAt`、`reason`）。`opportunity.stopLoss` 和 `targets` 为空。`candidate` 表示目标权重大于 0，`none` 表示空仓，`watch` 表示日线或 `rv` 还没准备好。

业务 POST 必须走启用了 JWT 的自定义域名，并带唯一的 `X-JWT-Token: Bearer <交易 JWT>`。函数只读取 `sub` 和 `exp`；验签由 FC 网关完成。默认 FC 域名上的业务 POST 会被拒绝。CORS 只允许 `https://yanxiao.me` 和 `https://www.yanxiao.me`。

定时消息走 FC 的 `POST /invoke`。旧的 `market-entry-recheck`、`market-trade-reconcile`、`market-order-protection` 若仍被触发，函数返回 `status: "retired"`，不会下单。部署后请在控制台删掉这些定时器。

## 调仓

`SIGNAL_ORDER_EXECUTE` 和 `SIGNAL_AUTO_ORDER_EXECUTE` 默认都不是 `true`。两个都设为 `true`，且 `SIGNAL_ORDER_MODE=live`、`BINANCE_BASE_URL=https://api.binance.com` 时，定时任务才按目标权重再平衡。

权益 = 自由 USDT + 自由 BTC × 最新价。差额用现货 `MARKET` 单调整：买入用 `quoteOrderQty`，卖出用 `quantity`。有锁定余额或未完成的 BTCUSDT 委托时跳过。同一决策日只提交一次；客户端订单号由决策日和数量决定，进程中断后按这个编号找回委托，避免重复下单。全局锁仍是订单前缀下的 `locks/btcusdt.json`。名义额低于交易所 `MIN_NOTIONAL` 时记为已对齐，不发尘埃单。

行情 K 线始终来自生产现货。本仓库没有现货测试网路径，也不再调用 `fapi`、`dapi` 或合约演示网。

## 环境变量

| 变量 | 默认 | 用途 |
| --- | --- | --- |
| `PORT` | `9000` | 监听端口 |
| `BINANCE_TIMEOUT_MS` | `8000` | 单次行情请求超时，1000–15000 |
| `SIGNAL_REQUEST_TIMEOUT_MS` | `90000` | 一次分析预算，5000–110000 |
| `SIGNAL_COOLDOWN_SECONDS` | `10` | 同一 `sub` 的手动分析间隔，0–300 |
| `OSS_BUCKET` / `OSS_REGION` | 空 | 决策归档、`rv` 缓存和订单状态。可用 `SIGNAL_ORDER_OSS_*` 或 `SIGNAL_SCANNER_OSS_*` 别名 |
| `OSS_NETWORK` | `public` | `public` 或 `internal` |
| `ACCESS_KEY_ID` / `ACCESS_KEY_SECRET` | 空 | 上述 OSS 的密钥 |
| `OSS_CONTENT_BUCKET` / `OSS_CONTENT_REGION` | 空 | 可选的独立归档桶，必须成对出现 |
| `PRIVATE_RESOURCE_ROOT` | `/private` | 归档前缀根 |
| `SIGNAL_ORDER_MODE` | 未启用 | 只有 `live` 可以下单 |
| `SIGNAL_ORDER_EXECUTE` | 关闭 | 总执行开关，必须显式 `true` |
| `SIGNAL_AUTO_ORDER_EXECUTE` | 关闭 | 定时再平衡开关，必须和上一行同时为 `true` |
| `BINANCE_BASE_URL` | 无 | 实盘只接受 `https://api.binance.com` |
| `BINANCE_API_KEY` / `BINANCE_API_SECRET` | 空 | 现货 HMAC 密钥。执行需要现货交易权限 |
| `SIGNAL_ORDER_OSS_PREFIX` | `private/market-signal-orders/v1` | 订单状态与锁的前缀 |

`npm run token` 在本地用 `BINANCE_SYNC_PRIVATE_KEY`、`BINANCE_SYNC_KEY_ID`、`BINANCE_SYNC_ISSUER`、`BINANCE_SYNC_AUDIENCE` 签发测试 JWT。函数不读取这些变量，私钥不能放进 FC。

不再读取百炼、`USE_DETERMINISTIC_MODELS`、`USE_M1_TRIGGER`、`SIGNAL_ALLOWED_SYMBOLS`、`MARKET_DATA_MODE`、`SIGNAL_AUTO_ANALYSIS_DAILY_LIMIT`、`SIGNAL_ORDER_MAX_RISK_USDT`、`SIGNAL_ORDER_MAX_HOLD_HOURS` 或任何 `LOCKED_*` 调参项。控制台里如果还留着这些变量，部署会原样保留，但代码不使用。

## 数据与缓存

日线来自 `GET /api/v3/klines?interval=1d`，最多 1000 根已收盘 K 线。HAR 使用真实 1 分钟收益，不用日 OHLC 近似。已完成 UTC 日的 `rv` 写在实例 `/tmp/binance-market-signal/btcusdt-rv-v1.json`，并在 OSS 已配置时写入 `private/market-signal-rv/v1/btcusdt.json`。冷启动会接着补齐缺失日期；补齐完成前目标保持 `warmup`，不会用残缺波动率下单。死区从这段最多 1000 日的窗口起点、仓位 0 开始重放。窗口早于研究样本起点时，路径可能和全历史回测差一个死区状态，直到策略在窗口内回到过 0。

决策归档仍在分析桶的 `records/trade-results/v1/decisions/` 与 `outcomes/<analysisId>/rebalance.json`。订单桶需要防覆盖写入，因此不能开启版本控制。执行账户还需要对 `locks/btcusdt.json` 的删除权限。

## 定时器

`s.yaml` 的 `analysisCron` 是 `30 2 0 * * *`（每天 00:02:30 UTC）。部署脚本只校正 `binance-market-analysis` 这一个定时器的 Cron，并保留它原来的启用状态和 payload。函数超时仍是 120 秒。

## 部署

`main` 推送运行 `.github/workflows/deploy-fc.yml`。密钥只有 `ALIYUN_FC_ACCESS_KEY_ID` 和 `ALIYUN_FC_ACCESS_KEY_SECRET`。部署保留环境变量、层、角色和资源，上传代码后用 `{"action":"health"}` 做冷启动检查。

```sh
npm ci --ignore-scripts
npm run check
npm test
python3 -m pip install -r scripts/requirements-deploy.txt
python3 -m unittest discover -s test -p 'test_deploy_fc.py' -v
npm run package
```

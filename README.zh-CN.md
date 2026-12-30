# 会话密钥金库

[English](README.md) | **简体中文**

用钱包签一次名，之后的小额付款不再弹窗。付款由浏览器里的一把临时密钥完成，它能做什么由合约限制。

这是一个能完整跑起来的示例：合约、负责索引和代付 gas 的服务端，以及一个卖三篇短文的网页，每篇 $0.05。

![一张橙色打孔卡，五个孔打掉了一个，旁边是已打开的文章](docs/card.png)

> [!WARNING]
> 代码未经审计，也没有部署到任何公开网络。不要放真钱。

## 运行

需要先装 [Foundry](https://getfoundry.sh) 和 [pnpm](https://pnpm.io/installation)。Node.js 由 pnpm 按项目指定的版本自动下载，数据库已内置。

```bash
git clone https://github.com/Tyler-LFG/session-key-vault.git
```
```bash
cd session-key-vault && pnpm install
```
```bash
pnpm dev
```

打开 http://localhost:3000，选 **Use the demo wallet**。演示钱包里有测试币，不用装任何插件。

可以试试：

1. 存入 $1.00，签一张卡，打开一篇文章。准备阶段钱包会问三次，付款时一次都不问。
2. 刚付完款就点 **Replace the last blocks**。付款会从账本上消失，卡上的孔也补回去；几秒后两者都回来，换了一个区块，钱只扣一次。
3. 取消卡片，再提现。这两步都由钱包直接调用合约，不经过服务端。

## 一次付款怎么走

```mermaid
sequenceDiagram
  participant B as 浏览器（会话密钥）
  participant S as 服务端
  participant V as 金库合约
  Note over B: 钱包签一次授权，不上链，不花钱
  B->>S: 下单
  S-->>B: 订单号、价格、阅读凭证
  B->>S: 会话密钥签名的付款
  S->>V: spend(...)，gas 由服务端付
  V-->>S: Spent 事件
  S-->>B: 确认数足够后返回文章
```

授权里写明这把密钥能付给谁、单笔多少、总共多少、什么时候到期，合约每次付款都会检查。密钥被偷了，最坏的结果是把剩余额度付给你原本选定的那家店。

## 难点在哪

**只扣一次。** 请求会重试，交易会丢，看到签名付款的人还可以抢先提交。合约会记下每个已付的订单，所以重复多少次都不会多扣。服务端也不看自己那笔交易成没成，只看链上有没有买家、卖家、金额、订单号都对得上的 `Spent` 事件，谁提交的都算。

**区块被替换。** 服务端不存余额，只存流水，每条流水属于一个区块，余额是流水之和。区块没了，删掉它，流水跟着删，余额自然就对了，不需要另写一套回滚逻辑。

**中途崩溃。** 代付程序先保存签好的交易，再发送。崩溃重启后重发的是同一笔，不会另外再造一笔。如果原来那笔再也无法上链，才会重新签一笔，而合约仍保证订单只扣一次。

**交易卡住。** 交易按顺序上链，前面一笔出的手续费太低，后面的付款就全都得等。代付程序会用更高的手续费把它换掉。旧的那笔仍有可能先上链，所以两笔都会跟踪。也可以配置多个代付账号，这样一笔卡住只影响它自己的账号。

其余内容在 [DESIGN.md](DESIGN.md)（英文）：各部分保证什么、出问题时会怎样、哪些没做。

## 测试

| | 检查什么 | 运行 |
|---|---|---|
| 合约 | 单元测试、模糊测试，以及在随机调用序列下始终成立的四条不变量 | `pnpm test:contracts` |
| 服务端 | 对着真实的本地链测区块替换、崩溃、交易卡住、多个代付账号、重复付款和抢先提交 | `pnpm test:server` |
| 浏览器 | 付款、取消、提现，以及中途替换区块 | `pnpm test:e2e` |

浏览器测试需要一个浏览器：先运行 `pnpm --filter @vault/web exec playwright install chromium`，或者用 `PW_CHANNEL=chrome pnpm test:e2e` 直接使用已安装的 Chrome。

服务端测试默认用内置数据库。设置 `TEST_DATABASE_URL` 可以改用你自己的 PostgreSQL，每个测试会在里面新建一个 schema，结束后不会删除。

## 目录

| | |
|---|---|
| [`contracts/`](contracts) | `SessionVault.sol`、测试，以及由它生成的 TypeScript 类型 |
| [`server/`](server) | 索引、代付、接口。TypeScript、Fastify、PostgreSQL |
| [`web/`](web) | 网页。Next.js、React、wagmi、viem |
| [`scripts/dev.ts`](scripts/dev.ts) | 启动本地链、部署合约，并运行其余部分 |

端口被占用时可以换：`WEB_PORT=3100 API_PORT=4100 RPC_PORT=8600 pnpm dev`。

仓库里的密钥是所有本地链通用的公开测试密钥，千万不要往里面转真钱。

## 许可证

[MIT](LICENSE)

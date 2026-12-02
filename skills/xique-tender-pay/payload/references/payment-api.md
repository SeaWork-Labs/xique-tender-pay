# 招标文件解读：接口与微信 SkillPay

本 Skill 通过包内 Node.js 脚本调用真实后端，支付由 Agent 客户端的官方微信 AI 支付工具执行。脚本不持有商户密钥，不要求客户登录喜鹊、申请 API Key 或安装喜鹊 MCP。

服务根地址以 `service.json` 为准，生产地址为 `https://ai.bidfile.qianlima.com/api`。以下占位符只说明协议，不可将示例订单、支付码或任务号用于真实调用。

## 接口顺序

所有业务接口都携带脚本生成的 `X-Xique-Task-Token`。它是单任务随机访问凭证，不是用户手填的 API Key；脚本自动保存在本机私有状态中，不向对话、报告或客服输出。

| 步骤 | 方法与路径（根地址之后） | 行为 |
| --- | --- | --- |
| 创建 | `POST /skillpay/v1/tender-analysis/tasks` | 无正文，另传 `Idempotency-Key`：32 位随机十六进制 runId；创建任务并冻结报价，不创建支付订单 |
| 上传 | `PUT /skillpay/v1/tender-analysis/tasks/{taskId}/file` | multipart 的 `file` 字段；支持 DOC/DOCX/PDF，最大 30 MB；同任务不可替换成另一文件 |
| 付费调用/恢复 | `POST /skillpay/v1/tender-analysis/tasks/{taskId}/invoke` | 无正文；未付返回 402，已付处理中返回 202，全部就绪返回 200 |
| 查询进度 | `GET /skillpay/v1/tender-analysis/tasks/{taskId}` | 只读，不重新下单或启动解析 |
| 读取文本 | `GET /skillpay/v1/tender-analysis/tasks/{taskId}/report` | Markdown；按 `nextOffset` 分页，脚本 `--all` 可读完 |
| 文件列表 | `GET /skillpay/v1/tender-analysis/tasks/{taskId}/files` | 三种文件：`report`、`framework`、`materials` |
| 下载 | `GET /skillpay/v1/tender-analysis/tasks/{taskId}/files/{type}/download` | 返回 DOCX 文件流，服务端核验任务凭证及付款权益 |
| 售后回执 | `GET /skillpay/v1/tender-analysis/tasks/{taskId}/receipt` | 商户订单号及客服说明 |

## HTTP 402 示例

首次付费调用的完整 URL：

```text
POST https://ai.bidfile.qianlima.com/api/skillpay/v1/tender-analysis/tasks/{taskId}/invoke
X-Xique-Task-Token: <脚本自动携带的任务凭证>
正文：空
```

未付款响应（金额为示例，必须使用实际响应报价）：

```http
HTTP/1.1 402 Payment Required
WeixinPay-Required: <payment_code>
X-Out-Trade-No: <out_trade_no>
Cache-Control: no-store
Content-Type: application/json
```

```json
{
  "code": 402,
  "message": "本次解析需要支付",
  "data": {
    "taskId": "<taskId>",
    "status": "AWAITING_PAYMENT",
    "paymentStatus": "UNPAID",
    "amountFen": 100,
    "currency": "CNY",
    "outTradeNo": "<out_trade_no>",
    "WeixinPay": {
      "WeixinPay-Required": "<payment_code>",
      "prompt": "将支付码交给官方微信支付工具，完成后恢复原任务。"
    }
  }
}
```

现有服务在 HTTP Header 和 `data.WeixinPay` 中提供支付提示。包内脚本优先读取响应头，其次读取 `data.WeixinPay`，再通过 CLI 的 `WeixinPay` 字段交给 Agent。该响应形式已通过 SeaWork 实际付款验证。

## Agent 支付与恢复

1. 先确认会话存在实际可调用的官方 `weixinpay_` 工具；未支持时按 SKILL.md 说明停止新购。
2. 执行 `node scripts/tender-pay.mjs start --file "文件绝对路径"`，保存 runId 并展示真实报价。
3. 执行 `node scripts/tender-pay.mjs invoke --run <runId>`。CLI 返回 `httpStatus: 402`、`outTradeNo` 和 `WeixinPay` 支付提示块，脚本自动保存商户订单号。
4. 将 `WeixinPay["WeixinPay-Required"]` 原样作为 `paymentCode`，按当前客户端工具定义调用官方 `weixinpay_pay`（工具名允许前缀），由用户授权付款。
5. 支付工具返回后，再次执行 `invoke --run <同一个runId>` 获取付费结果。脚本恢复下列现有请求，不重新上传、不另建任务：

```text
POST https://ai.bidfile.qianlima.com/api/skillpay/v1/tender-analysis/tasks/{taskId}/invoke
X-Xique-Task-Token: <原任务凭证>
X-Out-Trade-No: <先前保存的订单号>
正文：空，与首次 invoke 一致
```

后端通过微信查单或回调确认收款，不把支付码当成已付款证明。现有恢复请求仅回传原商户订单号和任务凭证。202 需等待生成后查询原任务；订单过期且用户决定重试时，才使用 `renew`，由后端确认旧单关闭后重开。

## 交付与售后

深度报告文本用于聊天摘要和问答，同时下载深度解析报告、投标文件完整框架、商务资料清单三份 DOCX。框架不是投标全文。以三个文件实际下载成功为交付完成，不能只凭任务 `DELIVERED` 声称用户已收到文件。

售后入口为「喜鹊标书AI」公众号 →「产品咨询」→ 输入“人工” → 获取客服二维码。退款需由用户向客服提供带订单号的微信支付截图，不索取任务访问凭证。

协议参考：[SkillHub 企业接入](https://skillhub.cn/tutorials#enterprise-upgrade)、[支付提示](https://skillhub.cn/tutorials#agent-pay-upgrade-return)、[支付后恢复](https://skillhub.cn/tutorials#best-practice-skill-prompt)。

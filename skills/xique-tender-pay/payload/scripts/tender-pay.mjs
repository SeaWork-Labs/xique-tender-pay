import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const service = JSON.parse(fs.readFileSync(new URL('../service.json', import.meta.url), 'utf8'));
const route = '/skillpay/v1/tender-analysis/tasks';

export function normalizeBaseUrl(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash
      || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw new Error('服务地址必须为 HTTPS；仅本机测试允许 HTTP');
  }
  return url.href.replace(/\/$/, '');
}

export function createClient({ root = path.join(os.homedir(), '.xique', 'skillpay', 'runs'), fetchImpl = fetch,
  baseUrl = service.baseUrl, secure = true } = {}) {
  const base = normalizeBaseUrl(baseUrl);
  function protectRoot() {
    if (fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) throw new Error('凭证目录不能为符号链接');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!secure) return;
    if (process.platform === 'win32') {
      const account = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
      execFileSync('icacls.exe', [root, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`], { windowsHide: true, stdio: 'ignore' });
    } else fs.chmodSync(root, 0o700);
  }
  function statePath(runId) {
    if (!/^[a-f0-9]{32}$/.test(runId || '')) throw new Error('runId 无效');
    return path.join(root, `${runId}.json`);
  }
  function save(state) {
    protectRoot();
    const target = statePath(state.runId);
    const temporary = `${target}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, target);
  }
  function load(runId) {
    const file = statePath(runId);
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error('状态文件不能为符号链接');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state.runId !== runId || !/^[A-Za-z0-9_-]{43,128}$/.test(state.token || '')) throw new Error('本地任务状态无效');
    normalizeBaseUrl(state.baseUrl);
    if (state.taskId && !/^spt_[a-f0-9]{32}$/.test(state.taskId)) throw new Error('本地任务标识无效');
    return state;
  }
  async function request(state, suffix, options = {}) {
    const headers = { 'X-Xique-Task-Token': state.token, ...options.headers };
    let response;
    try {
      response = await fetchImpl(`${state.baseUrl}${route}${suffix}`, {
        ...options, headers, redirect: 'error', signal: AbortSignal.timeout(90000),
      });
    } catch {
      throw Object.assign(new Error('请求结果暂不可确认，请用原 runId 恢复；不要重新创建购买'), { runId: state.runId });
    }
    if (options.binary) {
      if (!response.ok) throw Object.assign(new Error(`文件尚不可领取（HTTP ${response.status}）`), { runId: state.runId });
      return response;
    }
    let result;
    try { result = await response.json(); } catch { throw Object.assign(new Error('后端未返回有效 JSON，请恢复原任务'), { runId: state.runId }); }
    if (!(response.ok || response.status === 402)) {
      const message = typeof result.message === 'string' ? result.message.slice(0, 200) : '服务暂不可用';
      throw Object.assign(new Error(message.replaceAll(state.token, '[凭证已隐藏]')), { runId: state.runId, status: response.status });
    }
    if (result.code !== response.status) throw new Error('响应业务状态不一致，请查询原任务');
    const data = result.data;
    if (!data || typeof data !== 'object' || !/^spt_[a-f0-9]{32}$/.test(data.taskId || '')) throw new Error('后端任务响应无效');
    if (state.taskId && state.taskId !== data.taskId) throw new Error('后端返回了不匹配的任务');
    state.taskId = data.taskId;
    if (data.outTradeNo) state.outTradeNo = data.outTradeNo;
    else if (data.paymentStatus === 'NOT_CREATED') delete state.outTradeNo;
    save(state);
    const safe = {};
    for (const key of ['taskId', 'status', 'paymentStatus', 'reportStatus', 'frameworkStatus', 'materialsStatus',
      'amountFen', 'currency', 'description', 'fileSha256', 'outTradeNo', 'expiresAt', 'message', 'supportMessage', 'markdown', 'nextOffset', 'files']) {
      if (data[key] !== undefined) safe[key] = data[key];
    }
    const paymentCode = response.headers.get('WeixinPay-Required') || data.WeixinPay?.['WeixinPay-Required'];
    if (response.status === 402) {
      if (!paymentCode) throw new Error('缺少微信支付授权码，请恢复原订单');
      safe.WeixinPay = { 'WeixinPay-Required': paymentCode,
        prompt: '将 WeixinPay-Required 原样作为 paymentCode 交给当前会话的官方微信 AI 支付工具（如 weixinpay_pay，名称可带前缀），向用户申请支付授权；完成后恢复同一 runId。' };
    }
    return { runId: state.runId, httpStatus: response.status, ...safe };
  }
  async function start(filename, existingRunId) {
    const source = path.resolve(filename);
    const stat = fs.statSync(source);
    if (!stat.isFile() || stat.size === 0 || stat.size > 30 * 1024 * 1024) throw new Error('请提供不超过 30 MB 的招标文件');
    const bytes = fs.readFileSync(source);
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    const state = existingRunId ? load(existingRunId) : {
      runId: crypto.randomBytes(16).toString('hex'), token: crypto.randomBytes(32).toString('base64url'),
      baseUrl: base, fileSha256: sha, sourceName: path.basename(source), createdAt: new Date().toISOString(),
    };
    if (state.fileSha256 !== sha) throw new Error('文件与原任务不一致，请勿覆盖原购买');
    save(state);
    try {
      if (!state.taskId) await request(state, '', { method: 'POST', headers: { 'Idempotency-Key': state.runId } });
      const form = new FormData(); form.append('file', new Blob([bytes]), state.sourceName);
      return await request(state, `/${state.taskId}/file`, { method: 'PUT', body: form });
    } catch (error) { error.runId = state.runId; throw error; }
  }
  async function command(name, runId, options = {}) {
    const state = load(runId);
    if (!state.taskId) throw Object.assign(new Error('任务创建未确认，请用 start --run 原runId --file 原文件 恢复'), { runId });
    const prefix = `/${state.taskId}`;
    if (name === 'invoke') return request(state, `${prefix}/invoke`, { method: 'POST',
      headers: state.outTradeNo ? { 'X-Out-Trade-No': state.outTradeNo } : {} });
    if (name === 'renew') {
      if (!state.outTradeNo) throw new Error('当前没有可重开的订单，请查询原任务');
      return request(state, `${prefix}/checkout/renew`, { method: 'POST', headers: { 'X-Out-Trade-No': state.outTradeNo } });
    }
    if (['status', 'files', 'receipt'].includes(name)) return request(state, prefix + (name === 'status' ? '' : `/${name}`));
    if (name === 'report') {
      let offset = Number(options.offset || 0); const parts = []; let result;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset 无效');
      do {
        result = await request(state, `${prefix}/report?offset=${offset}&limit=12000`);
        if (typeof result.markdown !== 'string') throw new Error('报告正文无效');
        parts.push(result.markdown);
        if (result.nextOffset != null && (!Number.isSafeInteger(result.nextOffset) || result.nextOffset <= offset)) throw new Error('报告分页未前进');
        offset = result.nextOffset;
        if (parts.length > 200) throw new Error('报告过长，请按分段模式读取');
      } while (options.all && offset != null);
      return { ...result, markdown: parts.join('') };
    }
    if (name === 'download') {
      if (!['report', 'framework', 'materials'].includes(options.type) || !options.out) throw new Error('下载需要 --type report|framework|materials 和 --out 文件路径');
      const output = path.resolve(options.out);
      if (fs.existsSync(output)) throw new Error('目标文件已存在，请使用新文件名');
      const response = await request(state, `${prefix}/files/${options.type}/download`, { binary: true });
      if (!response.headers.get('content-type')?.includes('application/vnd.openxmlformats-officedocument.wordprocessingml.document')) throw new Error('后端未返回 Word 文件');
      const chunks = []; let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length; if (size > 30 * 1024 * 1024) throw new Error('下载文件超过大小限制'); chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      if (bytes.length < 4 || bytes[0] !== 80 || bytes[1] !== 75) throw new Error('下载文件格式异常');
      fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, bytes, { flag: 'wx' });
      return { runId, taskId: state.taskId, type: options.type, path: output, size,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    }
    throw new Error('支持 start、invoke、status、report、files、download、receipt、renew');
  }
  return { start, command };
}

export async function main(args = process.argv.slice(2)) {
  const [name, ...rest] = args; const options = {};
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) throw new Error('参数格式错误');
    const key = rest[i].slice(2);
    if (key === 'all') options.all = true;
    else { if (rest[i + 1] == null || rest[i + 1].startsWith('--')) throw new Error(`缺少 --${key} 的值`); options[key] = rest[++i]; }
  }
  const client = createClient({ baseUrl: options['base-url'] || service.baseUrl });
  if (name === 'start') {
    if (!options.file) throw new Error('start 需要 --file'); return client.start(options.file, options.run);
  }
  return client.command(name, options.run, options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(result => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)).catch(error => {
    process.stdout.write(`${JSON.stringify({ error: error.message, runId: error.runId, status: error.status })}\n`);
    process.exitCode = 1;
  });
}

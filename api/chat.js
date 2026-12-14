// 唯一的后端逻辑：把请求转发给模型，把 SSE 流原样推回浏览器。
//
// 本地开发时由 server.mjs 调用；线上由 Vercel 直接当 Serverless 函数跑。
// 两种环境的函数签名恰好一样，都是 (req, res)，所以这一份代码不用分叉。
//
// key 只在这个文件里出现，前端永远拿不到。

import { existsSync, readFileSync } from 'node:fs';

// 本地开发读 .env；Vercel 上环境变量由控制台注入，这里读不到文件就跳过
if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    // 已有的系统环境变量优先，方便临时覆盖
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

const BASE_URL = process.env.API_BASE_URL || 'https://api.deepseek.com';
const API_KEY = process.env.API_KEY;
const MODEL = process.env.MODEL || 'deepseek-chat';

// 大模型不能用"总时长超时"：一份长回答本来就可能要 60 秒以上，
// 掐总时长等于把正常回答也杀掉。真正该管的是两件事：
//   1. 首包超时 —— 请求发出去后，多久还没等到响应头
//   2. 空闲超时 —— 流已经开始，但两段数据之间停了多久
const CONNECT_TIMEOUT_MS = Number(process.env.CONNECT_TIMEOUT_MS || 20_000);
const IDLE_TIMEOUT_MS = Number(process.env.IDLE_TIMEOUT_MS || 30_000);

// Vercel 上函数默认跑几秒就被掐，流式回答必须显式放宽（Hobby 上限 60s）
export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' }).end('只支持 POST');
    return;
  }

  if (!API_KEY) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('服务端缺少 API_KEY，请检查环境变量配置');
    return;
  }

  const raw = await readBody(req);

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    res.writeHead(400).end('请求体不是合法 JSON');
    return;
  }

  const messages = payload.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    res.writeHead(400).end('messages 不能为空');
    return;
  }

  // 首包超时只覆盖"等到响应头"这一段，收到响应头就撤掉闹钟。
  // 后面的长回答由空闲超时负责，不会因为回答长被误杀。
  const connectAbort = new AbortController();
  const connectTimer = setTimeout(() => connectAbort.abort(), CONNECT_TIMEOUT_MS);

  // 用户关页面 / 点停止时，把上游请求一并掐掉，别白烧 token。
  // 注意这里监听的是 res 而不是 req：Node 16+ 里 req 的 'close'
  // 在请求体读完就会触发，会把上游流提前掐断。
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      connectAbort.abort();
    }
  });

  let upstream;
  try {
    upstream = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${API_KEY}`, // key 只在这一行出现
      },
      body: JSON.stringify({
        model: payload.model || MODEL,
        messages,
        temperature: payload.temperature ?? 0.7,
        stream: true,
        // 让服务端在流的最后补一条 usage，前端才能显示 token 用量
        // 个别厂商不支持这个字段，报 400 时删掉这一行即可
        stream_options: { include_usage: true },
      }),
      signal: connectAbort.signal,
    });
  } catch (err) {
    // AbortError 有两种来源：自己超时，或浏览器先断开。分开说清楚
    const reason =
      err.name === 'AbortError'
        ? clientGone
          ? '客户端已断开，放弃上游请求'
          : `等待模型响应超过 ${CONNECT_TIMEOUT_MS}ms，已放弃`
        : `连接模型服务失败：${err.message}`;
    console.error(reason);
    // 504 专门表示"上游超时"，和 502"上游挂了"区分开
    if (!clientGone && !res.writableEnded) {
      res.writeHead(504, { 'Content-Type': 'text/plain; charset=utf-8' }).end(reason);
    }
    return;
  } finally {
    clearTimeout(connectTimer);
  }

  // 上游报错（401/429/上下文超限等）原样透出，方便前端定位
  if (!upstream.ok) {
    const detail = await upstream.text();
    console.error('上游返回错误：', upstream.status, detail);
    if (!clientGone && !res.writableEnded) {
      res.writeHead(upstream.status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(detail);
    }
    return;
  }

  // 告诉浏览器：这是一条流，别缓存，边收边用
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();

  try {
    while (true) {
      const { done, value } = await readWithIdleTimeout(reader);
      if (done) break;
      if (clientGone) break;
      res.write(decoder.decode(value, { stream: true }));
    }
  } catch (err) {
    console.error('推流中断：', err.message);
    // 状态码 200 已经发出去了，改不了。只能在流里塞一条错误消息，
    // 前端拿到 { error } 才知道"这段回答是残的"，而不是以为说完了
    if (!clientGone && !res.writableEnded) {
      res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
    }
  } finally {
    reader.cancel().catch(() => {});
    if (!clientGone && !res.writableEnded) res.end();
  }
}

// 给每一次 read 套一个闹钟：流卡在半路时 read 会永远不返回，
// 没有这层保护，连接会一直挂着，用户看着光标闪，服务端啥也不知道
async function readWithIdleTimeout(reader) {
  let timer;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`超过 ${IDLE_TIMEOUT_MS}ms 没收到新数据`)),
          IDLE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// 读完整请求体
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

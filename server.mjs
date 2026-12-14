// 本地开发用的最小 Node 服务器。
//
// 它现在只干一件事：把 /api/chat 交给 api/chat.js 里同一个 handler。
// 页面、热更新、静态文件全部交给 Vite（npm run dev，端口 5173）。
//
// 为什么还要它：Vite 的代理只是转发，不能真的去调模型——
// 调模型需要 key，key 必须在 Node 进程里，不能在浏览器里。

import { createServer } from 'node:http';
import handler from './api/chat.js'; // 这个模块加载时会先把 .env 读进来

const PORT = Number(process.env.PORT || 3000);

createServer((req, res) => {
  handler(req, res).catch((err) => {
    console.error('未捕获错误：', err);
    if (!res.writableEnded) res.writeHead(500).end('服务端内部错误');
  });
}).listen(PORT, () => {
  console.log(`API 已启动：http://localhost:${PORT}/api/chat`);
  console.log('前端请另开一个终端跑 npm run dev');
});

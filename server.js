import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './src/app.js';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '127.0.0.1';
const dataDir = process.env.DATA_DIR || path.join(rootDir, 'data');

const app = createApp({ dataDir });
app.scheduler.start();

const server = app.server;
server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${port} 已被占用，请更换 PORT 后重试。`);
  } else {
    console.error('服务启动失败:', error);
  }
  process.exit(1);
});

server.listen(port, host, () => {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  console.log('');
  console.log('  时序 · 定时任务管理');
  console.log(`  本地地址   http://${host}:${port}`);
  console.log(`  数据目录   ${dataDir}`);
  console.log(`  调度时区   ${timezone}`);
  console.log('  按 Ctrl+C 停止服务');
  console.log('');
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n收到 ${signal}，正在关闭时序服务…`);
  try {
    await app.close();
  } catch (error) {
    console.error('关闭服务时出错:', error);
  }
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

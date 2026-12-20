import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = dirname(fileURLToPath(import.meta.url));
const apiEntry = resolve(currentDir, 'start.mjs');
const workerEntry = resolve(currentDir, 'worker-start.mjs');

const childEnv = {
  ...process.env,
  BRIEFDESK_MANAGED_BY_START_ALL: '1',
};

const children = new Map();
let shuttingDown = false;
let exitCode = 0;

function stopAll(signal = 'SIGTERM') {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children.values()) {
    if (!child.killed && child.exitCode === null) {
      try {
        child.kill(signal);
      } catch {
        // ignore if already exited
      }
    }
  }
  const forceTimer = setTimeout(() => {
    for (const child of children.values()) {
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    process.exit(exitCode);
  }, 6_000);
  forceTimer.unref?.();
}

function launch(name, entryPath) {
  const child = spawn(process.execPath, [entryPath], {
    stdio: 'inherit',
    env: childEnv,
  });
  children.set(name, child);
  child.on('exit', (code, signal) => {
    children.delete(name);
    if (!shuttingDown && code && code !== 0) {
      exitCode = code;
      console.error(`[start:all] ${name} 异常退出 (code=${code}${signal ? `, signal=${signal}` : ''})，正在停止其余进程...`);
      stopAll('SIGTERM');
    } else if (!shuttingDown && name === 'api') {
      stopAll('SIGTERM');
    }
    if (children.size === 0) {
      process.exit(exitCode);
    }
  });
  child.on('error', (error) => {
    console.error(`[start:all] 启动 ${name} 失败:`, error instanceof Error ? error.message : String(error));
    exitCode = 1;
    stopAll('SIGTERM');
  });
}

process.once('SIGINT', () => {
  console.log('\n[start:all] 收到 SIGINT，正在同时停止 API 与后台 Worker...');
  stopAll('SIGINT');
});

process.once('SIGTERM', () => {
  console.log('[start:all] 收到 SIGTERM，正在同时停止 API 与后台 Worker...');
  stopAll('SIGTERM');
});

console.log('[start:all] 正在一键启动 BriefDesk API 与后台同步 Worker...');
launch('api', apiEntry);
launch('worker', workerEntry);

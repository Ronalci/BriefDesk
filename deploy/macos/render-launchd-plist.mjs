import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [template, previous, output, label, user, group, appDir, nodeBin,
  dataDir, dbPath, vaultDir, keyFile, logDir, backupDir] = process.argv.slice(2);

function loadPlist(path) {
  const plist = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', '--', path]));
  if (plist.Label !== label) throw new Error(`Unexpected LaunchDaemon label in ${path}`);
  return plist;
}

const plist = loadPlist(template);
const worker = label === 'com.briefdesk.worker';
const vars = {
  ...plist.EnvironmentVariables,
  ...(previous ? loadPlist(previous).EnvironmentVariables : {}),
  BRIEFDESK_DATA_DIR: dataDir,
  BRIEFDESK_DB_PATH: dbPath,
  BRIEFDESK_VAULT_DIR: vaultDir,
  BRIEFDESK_KEY_FILE: keyFile,
  BRIEFDESK_BACKUP_DIR: backupDir,
};

for (const key of [
  'BRIEFDESK_INSTANCE_URL',
  ...(worker ? [
    'BRIEFDESK_SCHEDULER_ENABLED', 'BRIEFDESK_SCHEDULER_INTERVAL_MS',
    'BRIEFDESK_NOTIFY_DEFAULT_OPEN_ID', 'BRIEFDESK_NOTIFY_ALLOWED_SCOPES',
    'BRIEFDESK_NOTIFY_ALLOWED_CONNECTIONS', 'BRIEFDESK_NOTIFY_FEISHU_API_ORIGIN',
  ] : []),
]) {
  if (Object.hasOwn(process.env, key)) vars[key] = process.env[key];
}
if (worker) {
  for (const [key, alias] of [
    ['BRIEFDESK_NOTIFY_FEISHU_APP_ID', 'BRIEFDESK_FEISHU_NOTIFY_APP_ID'],
    ['BRIEFDESK_NOTIFY_FEISHU_APP_SECRET', 'BRIEFDESK_FEISHU_NOTIFY_APP_SECRET'],
    ['BRIEFDESK_NOTIFY_APPROVED_OPEN_IDS', 'BRIEFDESK_FEISHU_NOTIFY_APPROVED_OPEN_IDS'],
  ]) {
    const value = process.env[key] ?? process.env[alias] ?? (vars[key] || vars[alias] || '');
    vars[key] = vars[alias] = value;
  }
}

const logName = worker ? 'worker' : 'api';
Object.assign(plist, {
  UserName: user,
  GroupName: group,
  WorkingDirectory: appDir,
  ProgramArguments: [nodeBin, join(appDir, 'src/server', worker ? 'worker-start.mjs' : 'start.mjs')],
  EnvironmentVariables: vars,
  StandardOutPath: join(logDir, `${logName}.stdout.log`),
  StandardErrorPath: join(logDir, `${logName}.stderr.log`),
});
const xml = execFileSync('plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], { input: JSON.stringify(plist) });
writeFileSync(output, xml, { mode: 0o600, flag: 'wx' });

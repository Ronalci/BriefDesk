export const PUBLIC_EMAIL_DOMAINS_LIST = Object.freeze([
  'gmail.com',
  'googlemail.com',
  'qq.com',
  'foxmail.com',
  '163.com',
  '126.com',
  'yeah.net',
  'sina.com',
  'sohu.com',
  'aliyun.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'yahoo.com',
  'proton.me',
  'protonmail.com',
  '139.com',
  '189.cn',
  'wo.cn',
]);

export const PUBLIC_EMAIL_DOMAINS = new Set(PUBLIC_EMAIL_DOMAINS_LIST);

export const SHARED_EMAIL_PREFIXES = new Set([
  'ir', 'info', 'team', 'support', 'sales', 'hello', 'contact', 'admin', 'hr', 'legal', 'finance',
]);

export const BOT_EMAIL_PREFIXES = new Set([
  'noreply', 'no-reply', 'donotreply', 'do-not-reply', 'mailer-daemon', 'notifications', 'bot',
]);

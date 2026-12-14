import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withImmediateTransaction } from '../db/schema.mjs';

export const PUBLIC_EMAIL_DOMAINS = new Set([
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

const SHARED_EMAIL_PREFIXES = new Set([
  'ir', 'info', 'team', 'support', 'sales', 'hello', 'contact', 'admin', 'hr', 'legal', 'finance',
]);
const BOT_EMAIL_PREFIXES = new Set([
  'noreply', 'no-reply', 'donotreply', 'do-not-reply', 'mailer-daemon', 'notifications', 'bot',
]);

const COMPOUND_SURNAMES = new Set([
  '欧阳', '司马', '上官', '诸葛', '东方', '皇甫', '令狐', '慕容',
  '司徒', '宇文', '长孙', '夏侯', '端木', '公孙', '南宫', '百里',
  '独孤', '鲜于', '太史', '申屠',
]);

// Built-in Chinese character -> pinyin readings (extensible via registerPinyinEntries / options.pinyinMap)
const BASE_PINYIN_CHAR_MAP = {
  // Top surnames + compound surname chars
  '张': ['zhang'], '王': ['wang'], '李': ['li'], '刘': ['liu'], '陈': ['chen'],
  '杨': ['yang'], '赵': ['zhao'], '黄': ['huang'], '周': ['zhou'], '吴': ['wu'],
  '徐': ['xu'], '孙': ['sun'], '胡': ['hu'], '朱': ['zhu'], '高': ['gao'],
  '林': ['lin'], '何': ['he'], '郭': ['guo'], '马': ['ma'], '罗': ['luo'],
  '梁': ['liang'], '宋': ['song'], '郑': ['zheng'], '谢': ['xie'], '韩': ['han'],
  '唐': ['tang'], '冯': ['feng'], '于': ['yu'], '董': ['dong'], '萧': ['xiao'],
  '肖': ['xiao'], '程': ['cheng'], '曹': ['cao'], '袁': ['yuan'], '邓': ['deng'],
  '许': ['xu'], '傅': ['fu'], '沈': ['shen'], '曾': ['zeng'], '彭': ['peng'],
  '吕': ['lv', 'lyu'], '苏': ['su'], '卢': ['lu'], '蒋': ['jiang'], '蔡': ['cai'],
  '贾': ['jia'], '丁': ['ding'], '魏': ['wei'], '薛': ['xue'], '叶': ['ye'],
  '阎': ['yan'], '闫': ['yan'], '余': ['yu'], '潘': ['pan'], '杜': ['du'],
  '戴': ['dai'], '夏': ['xia'], '钟': ['zhong'], '汪': ['wang'], '田': ['tian'],
  '任': ['ren'], '姜': ['jiang'], '范': ['fan'], '方': ['fang'], '石': ['shi'],
  '姚': ['yao'], '谭': ['tan'], '廖': ['liao'], '邹': ['zou'], '熊': ['xiong'],
  '金': ['jin'], '陆': ['lu'], '郝': ['hao'], '孔': ['kong'], '白': ['bai'],
  '崔': ['cui'], '康': ['kang'], '毛': ['mao'], '邱': ['qiu'], '秦': ['qin'],
  '江': ['jiang'], '史': ['shi'], '顾': ['gu'], '侯': ['hou'], '邵': ['shao'],
  '孟': ['meng'], '龙': ['long'], '万': ['wan'], '段': ['duan'], '雷': ['lei'],
  '钱': ['qian'], '汤': ['tang'], '尹': ['yin'], '黎': ['li'], '易': ['yi'],
  '常': ['chang'], '武': ['wu'], '乔': ['qiao'], '贺': ['he'], '赖': ['lai'],
  '龚': ['gong'], '文': ['wen'], '庞': ['pang'], '樊': ['fan'], '兰': ['lan'],
  '殷': ['yin'], '施': ['shi'], '陶': ['tao'], '洪': ['hong'], '翟': ['zhai'],
  '安': ['an'], '颜': ['yan'], '倪': ['ni'], '严': ['yan'], '牛': ['niu'],
  '温': ['wen'], '芦': ['lu'], '季': ['ji'], '俞': ['yu'], '章': ['zhang'],
  '鲁': ['lu'], '葛': ['ge'], '伍': ['wu'], '韦': ['wei'], '申': ['shen'],
  '尤': ['you'], '毕': ['bi'], '聂': ['nie'], '丛': ['cong'], '焦': ['jiao'],
  '向': ['xiang'], '柳': ['liu'], '邢': ['xing'], '路': ['lu'], '岳': ['yue'],
  '齐': ['qi'], '沿': ['yan'], '梅': ['mei'], '莫': ['mo'], '庄': ['zhuang'],
  '辛': ['xin'], '管': ['guan'], '祝': ['zhu'], '左': ['zuo'], '涂': ['tu'],
  '谷': ['gu'], '祁': ['qi'], '时': ['shi'], '舒': ['shu'], '耿': ['geng'],
  '牟': ['mu', 'mou'], '卜': ['bu'], '路': ['lu'], '詹': ['zhan'], '关': ['guan'],
  '苗': ['miao'], '凌': ['ling'], '费': ['fei'], '纪': ['ji'], '靳': ['jin'],
  '盛': ['sheng'], '童': ['tong'], '欧': ['ou'], '阳': ['yang'], '司': ['si'],
  '诸': ['zhu'], '上': ['shang'], '官': ['guan'], '东': ['dong'], '皇': ['huang'],
  '甫': ['fu'], '令': ['ling'], '狐': ['hu'], '慕': ['mu'], '容': ['rong'],
  '徒': ['tu'], '宇': ['yu'], '长': ['chang', 'zhang'], '侯': ['hou'], '端': ['duan'],
  '木': ['mu'], '公': ['gong'], '南': ['nan'], '宫': ['gong'], '百': ['bai'],
  '里': ['li'], '独': ['du'], '孤': ['gu'], '鲜': ['xian'], '太': ['tai'],
  '单': ['shan', 'dan'], '解': ['xie', 'jie'], '仇': ['qiu', 'chou'], '查': ['zha', 'cha'],
  '区': ['ou', 'qu'], '乐': ['yue', 'le'],

  // Common given-name & transliteration characters
  '伟': ['wei'], '磊': ['lei'], '明': ['ming'], '瑞': ['rui'], '小': ['xiao'],
  '强': ['qiang'], '敏': ['min'], '静': ['jing'], '杰': ['jie'], '超': ['chao'],
  '芳': ['fang'], '娟': ['juan'], '涛': ['tao'], '华': ['hua'], '建': ['jian'],
  '国': ['guo'], '军': ['jun'], '勇': ['yong'], '艳': ['yan'], '娜': ['na'],
  '洋': ['yang'], '辉': ['hui'], '宇': ['yu'], '晨': ['chen'], '浩': ['hao'],
  '欣': ['xin'], '怡': ['yi'], '涵': ['han'], '思': ['si'], '雨': ['yu'],
  '子': ['zi'], '博': ['bo'], '天': ['tian'], '嘉': ['jia'], '智': ['zhi'],
  '远': ['yuan'], '诚': ['cheng'], '信': ['xin'], '西': ['xi'], '北': ['bei'],
  '中': ['zhong'], '大': ['da'], '平': ['ping'], '海': ['hai'], '飞': ['fei'],
  '翔': ['xiang'], '凤': ['feng'], '云': ['yun'], '峰': ['feng'], '山': ['shan'],
  '青': ['qing'], '红': ['hong'], '紫': ['zi'], '银': ['yin'], '玉': ['yu'],
  '竹': ['zhu'], '松': ['song'], '柏': ['bai', 'bo'], '春': ['chun'], '秋': ['qiu'],
  '冬': ['dong'], '光': ['guang'], '月': ['yue'], '星': ['xing'], '辰': ['chen'],
  '晓': ['xiao'], '亮': ['liang'], '旭': ['xu'], '凯': ['kai'], '俊': ['jun'],
  '豪': ['hao'], '帅': ['shuai'], '哲': ['zhe'], '轩': ['xuan'], '铭': ['ming'],
  '泽': ['ze'], '霖': ['lin'], '睿': ['rui'], '昊': ['hao'], '然': ['ran'],
  '宁': ['ning'], '永': ['yong'], '昌': ['chang'], '荣': ['rong'], '富': ['fu'],
  '贵': ['gui'], '德': ['de'], '仁': ['ren'], '义': ['yi'], '礼': ['li'],
  '慧': ['hui'], '颖': ['ying'], '洁': ['jie'], '清': ['qing'], '雪': ['xue'],
  '冰': ['bing'], '心': ['xin'], '琪': ['qi'], '瑶': ['yao'], '琳': ['lin'],
  '瑜': ['yu'], '瑾': ['jin'], '璇': ['xuan'], '璐': ['lu'], '婷': ['ting'],
  '妮': ['ni'], '薇': ['wei'], '菲': ['fei'], '莉': ['li'], '莎': ['sha'],
  '萍': ['ping'], '蓉': ['rong'], '荷': ['he'], '莲': ['lian'], '雅': ['ya'],
  '雯': ['wen'], '诗': ['shi'], '画': ['hua'], '琴': ['qin'], '棋': ['qi'],
  '书': ['shu'], '立': ['li'], '新': ['xin'], '正': ['zheng'], '兴': ['xing'],
  '旺': ['wang'], '达': ['da'], '成': ['cheng'], '功': ['gong'], '利': ['li'],
  '宏': ['hong'], '广': ['guang'], '福': ['fu'], '寿': ['shou'], '喜': ['xi'],
  '庆': ['qing'], '祥': ['xiang'], '兆': ['zhao'], '吉': ['ji'], '顺': ['shun'],
  '畅': ['chang'], '通': ['tong'], '亨': ['heng'], '振': ['zhen'], '威': ['wei'],
  '刚': ['gang'], '毅': ['yi'], '坚': ['jian'], '实': ['shi'], '稳': ['wen'],
  '健': ['jian'], '勤': ['qin'], '奋': ['fen'], '进': ['jin'], '发': ['fa'],
  '展': ['zhan'], '跃': ['yue'], '腾': ['teng'], '升': ['sheng'], '巍': ['wei'],
  '峻': ['jun'], '崇': ['chong'], '岭': ['ling'], '川': ['chuan'], '河': ['he'],
  '湖': ['hu'], '波': ['bo'], '浪': ['lang'], '涌': ['yong'], '泉': ['quan'],
  '溪': ['xi'], '源': ['yuan'], '润': ['run'], '沛': ['pei'], '洲': ['zhou'],
  '岛': ['dao'], '森': ['sen'], '禾': ['he'], '丰': ['feng'], '盈': ['ying'],
  '满': ['man'], '全': ['quan'], '一': ['yi'], '二': ['er'], '三': ['san'],
  '四': ['si'], '五': ['wu'], '六': ['liu'], '七': ['qi'], '八': ['ba'],
  '九': ['jiu'], '十': ['shi'], '老': ['lao'], '久': ['jiu'], '恒': ['heng'],
  '真': ['zhen'], '善': ['shan'], '美': ['mei'], '好': ['hao'], '佳': ['jia'],
  '优': ['you'], '秀': ['xiu'], '良': ['liang'], '英': ['ying'], '雄': ['xiong'],
  '才': ['cai'], '学': ['xue'], '知': ['zhi'], '理': ['li'], '梦': ['meng'],
  '希': ['xi'], '望': ['wang'], '志': ['zhi'], '力': ['li'], '科': ['ke'],
  '技': ['ji'], '玛': ['ma'], '莱': ['lai'], '特': ['te'], '简': ['jian'],
  '让': ['rang'], '迪': ['di'], '奥': ['ao'], '亚': ['ya'], '历': ['li'],
  '彼': ['bi'], '得': ['de'], '约': ['yue'], '翰': ['han'], '保': ['bao'],
  '迈': ['mai'], '克': ['ke'], '尔': ['er'], '艾': ['ai'], '伦': ['lun'],
  '汤': ['tang'], '姆': ['mu'], '丹': ['dan'], '尼': ['ni'], '露': ['lu'],
  '丝': ['si'], '珊': ['shan'], '爱': ['ai'], '卡': ['ka'], '伊': ['yi'],
  '维': ['wei'], '夏': ['xia'], '洛': ['luo'], '威': ['wei'], '斯': ['si'],
  '布': ['bu'], '朗': ['lang'], '琼': ['qiong'], '福': ['fu'], '德': ['de'],
};

const CUSTOM_PINYIN_CHAR_MAP = new Map();
const CUSTOM_PINYIN_PHRASE_MAP = new Map();

// Common bilingual transliteration hints (lower-cased)
const BILINGUAL_ALIASES = new Map([
  ['colin', ['科林']],
  ['ryan', ['瑞安']],
  ['andy', ['安迪']],
  ['leo', ['利奥', '雷欧']],
  ['maya', ['玛雅']],
  ['jean', ['简', '让']],
  ['colette', ['科莱特']],
  ['david', ['大卫']],
  ['michael', ['迈克尔']],
  ['peter', ['彼得']],
  ['john', ['约翰']],
  ['alex', ['亚历克斯']],
  ['科林', ['colin']],
  ['瑞安', ['ryan']],
  ['安迪', ['andy']],
  ['玛雅', ['maya']],
  ['科莱特', ['colette']],
]);

const KNOWN_EN_SURNAME_PINYINS = new Set(
  Object.values(BASE_PINYIN_CHAR_MAP).flat(),
);

export function registerPinyinEntries(entries = {}) {
  for (const [key, val] of Object.entries(entries || {})) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) continue;
    const readings = (Array.isArray(val) ? val : [val])
      .map((v) => String(v || '').trim().toLowerCase())
      .filter(Boolean);
    if (!readings.length) continue;
    if (cleanKey.length === 1 && /[\u4e00-\u9fff]/.test(cleanKey)) {
      CUSTOM_PINYIN_CHAR_MAP.set(cleanKey, readings);
    } else {
      CUSTOM_PINYIN_PHRASE_MAP.set(cleanKey, readings);
    }
  }
}

export function isPublicEmailDomain(domain) {
  const clean = String(domain || '').trim().toLowerCase();
  return Boolean(clean && PUBLIC_EMAIL_DOMAINS.has(clean));
}

/**
 * §4.1 Email normalization:
 * Lowercase & trim; strip dots and +tag ONLY for Gmail/Googlemail.
 */
export function normalizeEmail(raw) {
  let str = String(raw || '').trim();
  if (!str) return '';
  const angle = str.match(/<([^>\s]+@[^>\s]+)>/);
  if (angle) str = angle[1].trim();
  const lower = str.replace(/\s+/g, '').toLowerCase();
  const atIdx = lower.lastIndexOf('@');
  if (atIdx <= 0 || atIdx === lower.length - 1) return '';
  const local = lower.slice(0, atIdx);
  const domain = lower.slice(atIdx + 1);
  if (!domain.includes('.')) return '';
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    const cleanLocal = local.split('+')[0].replaceAll('.', '');
    return cleanLocal ? `${cleanLocal}@gmail.com` : '';
  }
  return `${local}@${domain}`;
}

/**
 * §4.1 Phone normalization:
 * Convert phone strings to E.164 format, defaulting to +86.
 */
export function normalizePhone(raw, { defaultCountryCode = '+86' } = {}) {
  const input = String(raw || '').trim();
  if (!input) return '';
  const noExt = input.replace(/(?:ext\.?|x|分机|转|#)\s*\d+$/i, '').trim();
  const compact = noExt.replace(/[\s().-]/g, '');
  if (!compact) return '';

  const ccDigits = String(defaultCountryCode || '+86').replace(/\D/g, '') || '86';

  if (compact.startsWith('+')) {
    const digits = compact.slice(1).replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) return '';
    return `+${digits}`;
  }

  if (compact.startsWith('00')) {
    const digits = compact.slice(2).replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) return '';
    return `+${digits}`;
  }

  const digits = compact.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return '';

  if (ccDigits === '86') {
    // 86 + 11-digit mobile or 86 + area code + landline
    if (/^861[3-9]\d{9}$/.test(digits) || (digits.length >= 12 && digits.startsWith('86'))) {
      return `+${digits}`;
    }
    // Domestic Chinese trunk 0 (e.g. 010-88886666 -> +861088886666)
    if (/^0\d{9,11}$/.test(digits)) {
      return `+86${digits.slice(1)}`;
    }
    return `+86${digits}`;
  }

  if (digits.startsWith(ccDigits) && digits.length > ccDigits.length + 6) {
    return `+${digits}`;
  }
  if (digits.startsWith('0') && digits.length >= 8) {
    return `+${ccDigits}${digits.slice(1)}`;
  }
  return `+${ccDigits}${digits}`;
}

function getCharPinyin(ch, customCharMap) {
  if (customCharMap.has(ch)) return customCharMap.get(ch);
  if (CUSTOM_PINYIN_CHAR_MAP.has(ch)) return CUSTOM_PINYIN_CHAR_MAP.get(ch);
  return BASE_PINYIN_CHAR_MAP[ch] || [];
}

function buildPinyinVariants(zhName, customCharMap, customPhraseMap) {
  if (!zhName) return { pinyinKeys: [], surnamePinyins: [] };

  const customPhrase = customPhraseMap.get(zhName) || CUSTOM_PINYIN_PHRASE_MAP.get(zhName);
  const chars = [...zhName];

  let surnameLen = 1;
  if (chars.length >= 2 && COMPOUND_SURNAMES.has(chars.slice(0, 2).join(''))) {
    surnameLen = 2;
  }
  const surnameStr = chars.slice(0, surnameLen).join('');
  const givenChars = chars.slice(surnameLen);

  let surnamePinyins = [];
  if (surnameLen === 2 && customPhraseMap.has(surnameStr)) {
    surnamePinyins = customPhraseMap.get(surnameStr);
  } else if (surnameLen === 2) {
    const p1 = getCharPinyin(chars[0], customCharMap);
    const p2 = getCharPinyin(chars[1], customCharMap);
    if (p1.length && p2.length) {
      surnamePinyins = p1.flatMap((a) => p2.map((b) => `${a}${b}`));
    }
  } else {
    surnamePinyins = getCharPinyin(chars[0], customCharMap);
  }

  const pinyinKeys = new Set();
  if (customPhrase) {
    for (const phrase of customPhrase) {
      const clean = phrase.replace(/\s+/g, ' ').trim();
      const parts = clean.split(' ').filter(Boolean);
      pinyinKeys.add(clean);
      pinyinKeys.add(parts.join(''));
      if (parts.length >= 2) {
        pinyinKeys.add(`${parts.slice(1).join(' ')} ${parts[0]}`);
        pinyinKeys.add(`${parts.slice(1).join('')}${parts[0]}`);
      }
    }
  }

  // Generate character-level Cartesian product (bounded for safety)
  if (chars.length >= 1 && chars.length <= 4) {
    const charReadings = chars.map((c) => getCharPinyin(c, customCharMap));
    if (charReadings.every((r) => r.length > 0)) {
      let combos = [[]];
      for (const options of charReadings) {
        const next = [];
        for (const prefix of combos) {
          for (const opt of options.slice(0, 2)) {
            next.push([...prefix, opt]);
          }
        }
        combos = next;
      }
      for (const parts of combos) {
        const sur = parts.slice(0, surnameLen).join('');
        const giv = parts.slice(surnameLen);
        const givJoined = giv.join('');
        const givSpaced = giv.join(' ');
        if (giv.length > 0) {
          pinyinKeys.add(`${sur} ${givJoined}`);
          pinyinKeys.add(`${givJoined} ${sur}`);
          pinyinKeys.add(`${sur}${givJoined}`);
          pinyinKeys.add(`${givJoined}${sur}`);
          if (giv.length > 1) {
            pinyinKeys.add(`${sur} ${givSpaced}`);
            pinyinKeys.add(`${givSpaced} ${sur}`);
          }
        } else {
          pinyinKeys.add(sur);
        }
      }
    }
  }

  return {
    pinyinKeys: [...pinyinKeys],
    surnamePinyins: [...new Set(surnamePinyins)],
  };
}

/**
 * §4.1 Name normalization:
 * - NFKC full-width -> half-width
 * - Strip honorifics / titles (Mr./Ms./Dr./总/经理/总监/先生/女士...)
 * - Split bilingual CN/EN names (e.g. "王磊 Leo", "Colin Ryan｜瑞安")
 * - Generate Chinese pinyin variants ("张伟" -> "zhang wei", "wei zhang", "zhangwei")
 */
export function normalizeName(raw, { pinyinMap = null } = {}) {
  const customCharMap = new Map();
  const customPhraseMap = new Map();
  if (pinyinMap && typeof pinyinMap === 'object') {
    for (const [k, v] of Object.entries(pinyinMap)) {
      const cleanK = String(k || '').trim();
      if (!cleanK) continue;
      const readings = (Array.isArray(v) ? v : [v])
        .map((x) => String(x || '').trim().toLowerCase())
        .filter(Boolean);
      if (!readings.length) continue;
      if (cleanK.length === 1 && /[\u4e00-\u9fff]/.test(cleanK)) {
        customCharMap.set(cleanK, readings);
      } else {
        customPhraseMap.set(cleanK, readings);
      }
    }
  }

  const empty = {
    raw: String(raw || ''),
    canonical: '',
    zhName: '',
    enName: '',
    enTokens: [],
    surname: '',
    givenName: '',
    surnamePinyins: [],
    enSurnames: [],
    pinyinKeys: [],
    keys: [],
  };

  let str = String(raw || '').normalize('NFKC').trim();
  if (!str) return empty;

  // Detect "Last, First" Latin format before stripping punctuation
  const commaLatin = str.match(/^([A-Za-z][A-Za-z'-]*)\s*,\s*([A-Za-z][A-Za-z'\s.-]*)$/);

  // Replace separators with spaces
  str = str
    .replace(/[|｜•·/\\()[\]{}【】「」—–:,，;；]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip English honorifics & role suffixes
  str = str
    .replace(/\b(?:mr|mrs|ms|miss|dr|prof|sir|madam)\.?(?=\s|$)/gi, ' ')
    .replace(/\b(?:jr|sr|phd|cfa|cpa|ceo|cfo|cto|coo|svp|evp|vp|md|director|manager|partner|analyst)\.?(?=\s|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Extract CJK runs and Latin tokens
  const zhRuns = (str.match(/[\u4e00-\u9fff]+/g) || []).map((seg) => {
    let clean = seg;
    // Strip multi-char Chinese title suffixes
    clean = clean.replace(/(?:副总经理|总经理|副总监|总监|副总裁|总裁|副董事长|董事长|副主任|主任|副主管|主管|副经理|经理|董秘|先生|女士|小姐|老师|博士|教授|律师)$/, '');
    // Strip trailing 总 when attached to surname/name (e.g. 王总, 张伟总)
    if (clean.length >= 2 && clean.endsWith('总')) {
      clean = clean.slice(0, -1);
    }
    return clean;
  }).filter(Boolean);

  // Also strip standalone Chinese title prefix like 分析师 / 客户
  let zhName = zhRuns.join('');
  if (zhName.length >= 4 && /^(?:分析师|负责人)/.test(zhName)) {
    zhName = zhName.replace(/^(?:分析师|负责人)/, '');
  }

  let enTokens = (str.match(/[a-zA-Z]+(?:['-][a-zA-Z]+)*/g) || [])
    .map((t) => t.toLowerCase().replace(/^'+|'+$/g, ''))
    .filter(Boolean);

  if (commaLatin && enTokens.length >= 2) {
    // Reorder "Last, First" -> "First Last" as primary, while keeping swapped order in keys
    const [last, ...rest] = enTokens;
    enTokens = [...rest, last];
  }

  const enName = enTokens.join(' ');

  // Extract surname & given name
  let surname = '';
  let givenName = '';
  if (zhName) {
    if (zhName.length >= 2 && COMPOUND_SURNAMES.has(zhName.slice(0, 2))) {
      surname = zhName.slice(0, 2);
      givenName = zhName.slice(2);
    } else if (zhName.length >= 2) {
      surname = zhName[0];
      givenName = zhName.slice(1);
    } else {
      surname = zhName;
    }
  }

  const { pinyinKeys, surnamePinyins } = buildPinyinVariants(zhName, customCharMap, customPhraseMap);

  // Candidate English surnames
  const enSurnames = new Set();
  if (enTokens.length >= 2) {
    // Western order: First Last -> last token is surname
    enSurnames.add(enTokens[enTokens.length - 1]);
    // Romanized Chinese order: Zhang Wei -> first token may be surname
    if (KNOWN_EN_SURNAME_PINYINS.has(enTokens[0])) {
      enSurnames.add(enTokens[0]);
    }
  }

  const keys = new Set();
  const canonical = [zhName, enName].filter(Boolean).join(' ').trim();
  if (canonical) keys.add(canonical);
  if (zhName) keys.add(zhName);
  if (enName) keys.add(enName);

  for (const pk of pinyinKeys) keys.add(pk);

  if (enTokens.length >= 2) {
    keys.add(enTokens.join(''));
    const reversed = [...enTokens.slice(1), enTokens[0]].join(' ');
    keys.add(reversed);
    keys.add([...enTokens.slice(1), enTokens[0]].join(''));
    if (enTokens.length === 2) {
      keys.add(`${enTokens[1]} ${enTokens[0]}`);
      keys.add(`${enTokens[1]}${enTokens[0]}`);
    }
  }

  // Bilingual transliteration aliases
  for (const tok of enTokens) {
    const aliases = BILINGUAL_ALIASES.get(tok);
    if (aliases) {
      for (const a of aliases) keys.add(a);
    }
  }
  if (zhName && BILINGUAL_ALIASES.has(zhName)) {
    for (const a of BILINGUAL_ALIASES.get(zhName)) keys.add(a);
  }

  return {
    raw: String(raw || ''),
    canonical,
    zhName,
    enName,
    enTokens,
    surname,
    givenName,
    surnamePinyins,
    enSurnames: [...enSurnames],
    pinyinKeys,
    keys: [...keys],
  };
}

/**
 * §4.1 Company normalization:
 * - Strip corporate suffixes (有限公司, 股份, Ltd, Inc, Corp, LLC...)
 * - Strictly exclude public email domains (QQ, 163, 126, Gmail, Outlook, etc.)
 */
export function normalizeCompany(raw) {
  let str = String(raw || '').normalize('NFKC').trim();
  if (!str) return '';

  // Handle email or bare domain inputs
  if (str.includes('@')) {
    const domain = str.split('@').pop()?.trim().toLowerCase() || '';
    if (!domain || isPublicEmailDomain(domain)) return '';
    str = domain;
  }

  const lower = str.toLowerCase();
  if (isPublicEmailDomain(lower)) return '';

  // Domain-like string (e.g. cobalt.com / cobalt.com.cn) -> extract primary label
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(lower)) {
    const strippedDomain = lower.replace(/\.(?:com\.cn|org\.cn|net\.cn|gov\.cn|co\.uk|co\.jp|com|cn|net|org|io|ai|co|tech|dev|capital|fund|vc)$/i, '');
    return strippedDomain.split('.')[0] || lower;
  }

  let cleaned = lower
    .replace(/[（(][^）)]*(?:中国|china|hk|香港|北京|上海|深圳|us)[^）)]*[）)]/gi, ' ')
    .replace(/[,，.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip English corporate legal suffixes iteratively
  const enSuffixRe = /(?:,|\s)+(?:incorporated|inc|limited|ltd|corporation|corp|co\.?,?\s*ltd|llc|llp|lp|plc|gmbh|pte|pty|co)\.?$/i;
  for (let i = 0; i < 3; i += 1) {
    const next = cleaned.replace(enSuffixRe, '').trim();
    if (next === cleaned) break;
    cleaned = next.replace(/[,，.]+$/g, '').trim();
  }

  // Strip Chinese corporate legal suffixes iteratively
  const zhSuffixRe = /(?:集团股份有限公司|集团有限责任公司|集团有限公司|股份有限公司|有限责任公司|股份公司|有限公司|股份|集团|公司)$/;
  for (let i = 0; i < 3; i += 1) {
    const next = cleaned.replace(zhSuffixRe, '').trim();
    if (!next || next === cleaned) break;
    cleaned = next;
  }

  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (!cleaned || isPublicEmailDomain(cleaned)) return '';
  return cleaned;
}

function safeParseJson(str) {
  if (!str) return null;
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function orderedPair(a, b) {
  return a < b ? [a, b] : [b, a];
}

function normalizeTitle(raw) {
  const s = String(raw || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!s) return '';
  const map = {
    'vp': 'vice president',
    '副总裁': 'vice president',
    'md': 'managing director',
    '董事总经理': 'managing director',
    'ceo': 'chief executive officer',
    '首席执行官': 'chief executive officer',
    'cfo': 'chief financial officer',
    '首席财务官': 'chief financial officer',
    'cto': 'chief technology officer',
    '首席技术官': 'chief technology officer',
    'coo': 'chief operating officer',
    '投资总监': 'investment director',
  };
  return map[s] || s;
}

function isPlaceholderName(displayName, nativeId) {
  const dn = String(displayName || '').trim();
  if (!dn) return true;
  if (dn === String(nativeId || '').trim()) {
    if (dn.includes('@') || /^(?:ou_|on_|uid_|wm_|wo_|emp_)/i.test(dn)) {
      return true;
    }
  }
  if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(dn)) return true;
  return false;
}

function deriveEmailLocalNameHint(email) {
  if (!email) return null;
  const local = email.split('@')[0] || '';
  const cleaned = local.replace(/[._-]+/g, ' ').replace(/\d+/g, ' ').trim();
  if (cleaned.length < 2) return null;
  return normalizeName(cleaned);
}

function buildIdentityProfile(ident, attrs, extra, orgContext, pinyinMap) {
  const emails = new Set();
  const signatureEmails = new Set();
  const phones = new Set();
  const remarkPhones = new Set();
  const titles = new Set();
  const rawNames = [];
  const companyTokens = new Set();
  const domains = new Set();
  let isDelegateRole = false;
  const delegateForTargets = new Set();

  if (ident.channel === 'email') {
    const ne = normalizeEmail(ident.native_id);
    if (ne) {
      emails.add(ne);
      const dom = ne.split('@')[1];
      if (dom && !isPublicEmailDomain(dom)) {
        domains.add(dom);
        const normDomCo = normalizeCompany(dom);
        if (normDomCo) companyTokens.add(normDomCo);
      }
    }
  }

  for (const attr of attrs) {
    const type = String(attr.type || '').toLowerCase();
    const val = attr.raw_value || attr.norm_value || '';
    const source = String(attr.source || '').toLowerCase();

    if (type === 'email' || type === 'reply_to') {
      const ne = normalizeEmail(val);
      if (ne) {
        emails.add(ne);
        if (source.includes('signature') || source.includes('remark') || type === 'reply_to' || ident.channel !== 'email') {
          signatureEmails.add(ne);
        }
        const dom = ne.split('@')[1];
        if (dom && !isPublicEmailDomain(dom)) {
          domains.add(dom);
          const normDomCo = normalizeCompany(dom);
          if (normDomCo) companyTokens.add(normDomCo);
        }
      }
    } else if (type === 'phone' || type === 'mobile' || type === 'remark_mobile' || type === 'remark_mobiles') {
      const np = normalizePhone(val);
      if (np) {
        phones.add(np);
        if (source.includes('remark')) remarkPhones.add(np);
      }
    } else if (type === 'name' || type === 'en_name' || type === 'remark_name') {
      if (val) rawNames.push(String(val));
    } else if (type === 'title' || type === 'position') {
      const nt = normalizeTitle(val);
      if (nt) titles.add(nt);
    } else if (type === 'company' || type === 'corp_name' || type === 'remark_corp_name' || type === 'organization' || type === 'org') {
      const nc = normalizeCompany(val);
      if (nc) companyTokens.add(nc);
    } else if (type === 'domain') {
      const d = String(val).trim().toLowerCase();
      if (d && !isPublicEmailDomain(d)) {
        domains.add(d);
        const nc = normalizeCompany(d);
        if (nc) companyTokens.add(nc);
      }
    } else if (type === 'role' && String(val).startsWith('delegate_for:')) {
      isDelegateRole = true;
      delegateForTargets.add(String(val).slice('delegate_for:'.length));
    }
  }

  // Also expand organization mappings (aliases & domain aliases -> canonical org ID/name)
  const orgIds = new Set();
  for (const dom of domains) {
    const orgId = orgContext.domainToOrg.get(dom);
    if (orgId) orgIds.add(orgId);
  }
  for (const co of companyTokens) {
    const orgId = orgContext.nameToOrg.get(co);
    if (orgId) orgIds.add(orgId);
  }

  // Affiliations tied to the identity's current person
  const affiliations = orgContext.personAffiliations.get(ident.resolvedPersonId) || [];
  for (const aff of affiliations) {
    orgIds.add(aff.organizationId);
    const orgName = orgContext.orgNames.get(aff.organizationId);
    if (orgName) companyTokens.add(orgName);
    if (aff.title) titles.add(normalizeTitle(aff.title));
  }

  // Names: include display_name if not placeholder, and combined "zhName enName" if separate attrs exist
  if (!isPlaceholderName(ident.display_name, ident.native_id)) {
    rawNames.unshift(ident.display_name);
  }
  const uniqueRawNames = [...new Set(rawNames.map((n) => n.trim()).filter(Boolean))];
  const parsedNames = uniqueRawNames.map((n) => normalizeName(n, { pinyinMap })).filter((n) => n.canonical);

  // Merge separate zhName & enName attrs (e.g. Feishu userProfile has name='王磊' and en_name='Leo')
  const combinedZh = parsedNames.find((p) => p.zhName)?.zhName || '';
  const combinedEn = parsedNames.find((p) => p.enName)?.enName || '';
  if (combinedZh && combinedEn && !parsedNames.some((p) => p.zhName === combinedZh && p.enName === combinedEn)) {
    parsedNames.push(normalizeName(`${combinedZh} ${combinedEn}`, { pinyinMap }));
  }

  // Fallback email local-part hint only when no real name exists
  const emailHint = parsedNames.length === 0 && emails.size > 0
    ? deriveEmailLocalNameHint([...emails][0])
    : null;

  const recallNameKeys = new Set();
  for (const pn of parsedNames) {
    for (const k of pn.keys) recallNameKeys.add(k);
    // Single-token given name recall (e.g. "Colin" <-> "Colin Ryan")
    for (const tok of pn.enTokens) {
      if (tok.length >= 3) recallNameKeys.add(tok);
    }
  }
  if (emailHint) {
    for (const k of emailHint.keys) recallNameKeys.add(k);
    for (const tok of emailHint.enTokens) {
      if (tok.length >= 3) recallNameKeys.add(tok);
    }
  }

  const surnameKeys = new Set();
  for (const pn of parsedNames) {
    if (pn.surname) surnameKeys.add(pn.surname);
    for (const sp of pn.surnamePinyins) surnameKeys.add(sp);
    for (const es of pn.enSurnames) surnameKeys.add(es);
  }

  return {
    identity: ident,
    personId: ident.resolvedPersonId,
    emails,
    signatureEmails,
    phones,
    remarkPhones,
    titles,
    parsedNames,
    emailHint,
    recallNameKeys: [...recallNameKeys],
    surnameKeys: [...surnameKeys],
    companyTokens,
    domains,
    orgIds,
    affiliations,
    authoritativeTenant: attrs.some((a) => a.authority === 'authoritative') ? (ident.tenant_key || '') : '',
    isDelegateRole,
    delegateForTargets,
    projectIds: extra.projectIds || new Set(),
    threadIds: extra.threadIds || new Set(),
    chatIds: extra.chatIds || new Set(),
  };
}

function compareNames(profA, profB) {
  const namesA = profA.parsedNames;
  const namesB = profB.parsedNames;

  // When one side lacks a real name, check email local-part hint without imposing -4 mismatch penalty
  if (namesA.length === 0 || namesB.length === 0) {
    const listA = namesA.length ? namesA : profA.emailHint ? [profA.emailHint] : [];
    const listB = namesB.length ? namesB : profB.emailHint ? [profB.emailHint] : [];
    if (!listA.length || !listB.length) {
      return { weight: 0, tier: 'unknown', detail: '缺少可比对姓名' };
    }
    for (const a of listA) {
      for (const b of listB) {
        const setA = new Set(a.keys);
        if (b.keys.some((k) => setA.has(k))) {
          return { weight: 2, tier: 'pinyin_or_bilingual', detail: `邮箱前缀与姓名对应 (${a.canonical} ↔ ${b.canonical})` };
        }
        if (a.enTokens.length === 1 && a.enTokens[0].length >= 3 && b.enTokens.includes(a.enTokens[0])) {
          return { weight: 2, tier: 'pinyin_or_bilingual', detail: `邮箱前缀与英文名对应 (${a.enTokens[0]})` };
        }
        if (b.enTokens.length === 1 && b.enTokens[0].length >= 3 && a.enTokens.includes(b.enTokens[0])) {
          return { weight: 2, tier: 'pinyin_or_bilingual', detail: `邮箱前缀与英文名对应 (${b.enTokens[0]})` };
        }
      }
    }
    return { weight: 0, tier: 'unknown', detail: '一方仅有邮箱/ID，无显示名' };
  }

  // 1. Exact canonical match (+3)
  for (const a of namesA) {
    for (const b of namesB) {
      if (a.canonical && b.canonical && a.canonical === b.canonical) {
        return { weight: 3, tier: 'exact', detail: `规范姓名完全相同 (${a.canonical})` };
      }
      if (a.zhName && b.zhName && a.zhName === b.zhName) {
        return { weight: 3, tier: 'exact', detail: `中文姓名完全相同 (${a.zhName})` };
      }
      if (a.enName && b.enName && a.enName === b.enName && (a.enTokens.length >= 2 || (!a.zhName && !b.zhName))) {
        return { weight: 3, tier: 'exact', detail: `英文姓名完全相同 (${a.enName})` };
      }
    }
  }

  // 2. Pinyin, CN/EN bilingual, or single first-name correspondence (+2)
  for (const a of namesA) {
    const keysA = new Set(a.keys);
    for (const b of namesB) {
      const sharedKey = b.keys.find((k) => keysA.has(k));
      if (sharedKey) {
        return { weight: 2, tier: 'pinyin_or_bilingual', detail: `拼音或中英文名对应 (${sharedKey})` };
      }
      if (a.enTokens.length === 1 && a.enTokens[0].length >= 3 && b.enTokens.includes(a.enTokens[0])) {
        return { weight: 2, tier: 'pinyin_or_bilingual', detail: `英文名/简称对应 (${a.enTokens[0]} ↔ ${b.enName || b.canonical})` };
      }
      if (b.enTokens.length === 1 && b.enTokens[0].length >= 3 && a.enTokens.includes(b.enTokens[0])) {
        return { weight: 2, tier: 'pinyin_or_bilingual', detail: `英文名/简称对应 (${a.enName || a.canonical} ↔ ${b.enTokens[0]})` };
      }
    }
  }

  // 3. Same surname only (+0.5)
  const surnamesB = new Set(profB.surnameKeys);
  const sharedSurname = profA.surnameKeys.find((s) => surnamesB.has(s));
  if (sharedSurname) {
    return { weight: 0.5, tier: 'same_surname', detail: `仅同姓 (${sharedSurname})` };
  }

  // 4. Clearly different (-4)
  return {
    weight: -4,
    tier: 'mismatch',
    detail: `姓名明显不同 (${namesA[0].canonical} vs ${namesB[0].canonical})`,
  };
}

function periodsOverlap(affA, affB) {
  const startA = affA.validFrom ? Date.parse(affA.validFrom) : -Infinity;
  const endA = affA.validTo ? Date.parse(affA.validTo) : Infinity;
  const startB = affB.validFrom ? Date.parse(affB.validFrom) : -Infinity;
  const endB = affB.validTo ? Date.parse(affB.validTo) : Infinity;
  if (Number.isNaN(startA) || Number.isNaN(endA) || Number.isNaN(startB) || Number.isNaN(endB)) {
    return true;
  }
  return startA <= endB && startB <= endA;
}

function compareCompanies(profA, profB) {
  const hasA = profA.companyTokens.size > 0 || profA.domains.size > 0 || profA.orgIds.size > 0;
  const hasB = profB.companyTokens.size > 0 || profB.domains.size > 0 || profB.orgIds.size > 0;

  if (!hasA || !hasB) {
    // Check authoritative internal tenant match when both are internal directory members
    if (profA.authoritativeTenant && profA.authoritativeTenant === profB.authoritativeTenant) {
      return { weight: 3, match: true, conflict: false, detail: `同企业租户 (${profA.authoritativeTenant})` };
    }
    return { weight: 0, match: false, conflict: false, detail: '缺少双方企业/域名信息' };
  }

  // 1. Same organization ID
  for (const orgId of profA.orgIds) {
    if (profB.orgIds.has(orgId)) {
      return { weight: 3, match: true, conflict: false, detail: `同组织实体 (${orgId})` };
    }
  }

  // 2. Same non-public domain
  for (const d of profA.domains) {
    if (profB.domains.has(d)) {
      return { weight: 3, match: true, conflict: false, detail: `企业域名一致 (${d})` };
    }
  }

  // 3. Same normalized company / domain stem (including leading token match e.g. 'cobalt' vs 'cobalt capital')
  for (const coA of profA.companyTokens) {
    if (profB.companyTokens.has(coA)) {
      return { weight: 3, match: true, conflict: false, detail: `企业名称/域名主体一致 (${coA})` };
    }
    for (const coB of profB.companyTokens) {
      const tokA = coA.split(/\s+/)[0];
      const tokB = coB.split(/\s+/)[0];
      if (tokA.length >= 3 && (coB === tokA || tokB === tokA)) {
        return { weight: 3, match: true, conflict: false, detail: `企业名称与域名一致 (${coA} ↔ ${coB})` };
      }
    }
  }

  // 4. Company conflict (-3, or -1.5 if non-overlapping employment periods)
  if (profA.affiliations.length > 0 && profB.affiliations.length > 0) {
    const anyOverlap = profA.affiliations.some((a) =>
      profB.affiliations.some((b) => periodsOverlap(a, b)),
    );
    if (!anyOverlap) {
      return {
        weight: -1.5,
        match: false,
        conflict: true,
        nonOverlapping: true,
        detail: '公司不同但任职时间不重叠（可能已换工作，扣分减半 -1.5）',
      };
    }
  }

  return {
    weight: -3,
    match: false,
    conflict: true,
    nonOverlapping: false,
    detail: `公司冲突 (${[...profA.companyTokens, ...profA.domains][0]} vs ${[...profB.companyTokens, ...profB.domains][0]})`,
  };
}

export const DEFAULT_SIGNAL_WEIGHTS = Object.freeze({
  phone_match: 8,
  signature_or_email_match: 7,
  name_exact: 3,
  name_pinyin_or_bilingual: 2,
  name_same_surname: 0.5,
  name_mismatch: -4,
  company_match: 3,
  company_conflict: -3,
  company_conflict_non_overlapping: -1.5,
  title_match: 1,
  same_project_or_thread: 1.5,
  content_continuity: 2,
  co_participant_interaction: -6,
});

const MIN_AUTO_MERGE_SAMPLES = 50;
const MIN_AUTO_MERGE_PRECISION = 0.995;
const verifiedDecisionStats = new WeakSet();

function minimumCalibrationSamples(value) {
  const count = Number(value);
  return Number.isSafeInteger(count) ? Math.max(count, MIN_AUTO_MERGE_SAMPLES) : MIN_AUTO_MERGE_SAMPLES;
}

function sampleToFeatureMap(sample) {
  const features = {};
  if (Array.isArray(sample.breakdown)) {
    for (const b of sample.breakdown) {
      if (b?.signal && Object.prototype.hasOwnProperty.call(DEFAULT_SIGNAL_WEIGHTS, b.signal)) {
        features[b.signal] = 1;
      }
    }
  } else if (sample.signals && typeof sample.signals === 'object') {
    for (const [k, v] of Object.entries(sample.signals)) {
      if (Object.hasOwn(DEFAULT_SIGNAL_WEIGHTS, k) && Number.isFinite(Number(v)) && Number(v) !== 0) {
        features[k] = 1;
      }
    }
  }
  return features;
}

function normalizeLabel(rawLabel) {
  if (rawLabel === 1 || rawLabel === true || rawLabel === 'same' || rawLabel === 'confirmed' || rawLabel === 'confirm' || rawLabel === 'merge') {
    return 1;
  }
  if (rawLabel === 0 || rawLabel === false || rawLabel === 'different' || rawLabel === 'rejected' || rawLabel === 'reject' || rawLabel === 'split') {
    return 0;
  }
  return null;
}

function extractSamplesFromStore(store) {
  const db = store.db;
  const samples = [];
  const seenKeys = new Set();

  const linkRows = db.prepare(
    `SELECT identity_id, person_id, status, evidence
     FROM identity_link
     WHERE status IN ('confirmed', 'rejected')
       AND COALESCE(decided_by, '') NOT LIKE 'system:%' AND COALESCE(decided_by, '') <> 'system'`,
  ).all();

  for (const row of linkRows) {
    const ev = safeParseJson(row.evidence) || {};
    const breakdown = Array.isArray(ev.breakdown) ? ev.breakdown : null;
    const signals = ev.signals && typeof ev.signals === 'object' ? ev.signals : null;
    if (!breakdown && !signals) continue;
    const label = normalizeLabel(row.status);
    if (label === null) continue;
    const key = `link:${row.identity_id}:${row.person_id}:${row.status}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    samples.push({
      label,
      breakdown,
      signals,
    });
  }

  const eventRows = db.prepare(
    `SELECT id, event_type, payload_json
     FROM identity_event
     WHERE event_type IN ('confirm', 'reject', 'merge', 'split')
       AND actor NOT LIKE 'system:%' AND actor <> 'system'`,
  ).all();

  for (const evRow of eventRows) {
    const payload = safeParseJson(evRow.payload_json) || {};
    const breakdown = Array.isArray(payload.breakdown)
      ? payload.breakdown
      : Array.isArray(payload.evidence?.breakdown)
        ? payload.evidence.breakdown
        : null;
    const signals = payload.signals || payload.evidence?.signals || null;
    if (!breakdown && !signals) continue;
    const label = normalizeLabel(evRow.event_type);
    if (label === null) continue;
    const key = payload.identityId && payload.personId
      ? `link:${payload.identityId}:${payload.personId}:${label === 1 ? 'confirmed' : 'rejected'}`
      : `event:${evRow.id}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    samples.push({
      label,
      breakdown,
      signals,
    });
  }

  return samples;
}

export function collectIdentityCalibrationData(storeOrSamples, minSamples) {
  const rawSamples = Array.isArray(storeOrSamples) ? storeOrSamples : extractSamplesFromStore(storeOrSamples);
  const dataset = [];
  for (const sample of rawSamples) {
    if (!sample || typeof sample !== 'object') continue;
    const y = normalizeLabel(sample.label ?? sample.decision ?? sample.status);
    if (y === null) continue;
    const x = sampleToFeatureMap(sample);
    if (Object.keys(x).length) {
      dataset.push({ y, x, predictedPositive: sample.predictedPositive !== false });
    }
  }

  const sampleCount = dataset.length;
  const positiveCount = dataset.filter((sample) => sample.y === 1).length;
  const negativeCount = sampleCount - positiveCount;
  const predictedPositives = dataset.filter((sample) => sample.predictedPositive);
  const truePositiveCount = predictedPositives.filter((sample) => sample.y === 1).length;
  const predictedPositiveCount = predictedPositives.length;
  const minimum = minimumCalibrationSamples(minSamples);
  const empiricalPrecision = sampleCount >= minimum && positiveCount > 0 && negativeCount > 0 &&
    predictedPositiveCount >= minimum
    ? truePositiveCount / predictedPositiveCount
    : 0;
  const decisionStats = Object.freeze({
    minSamples: minimum,
    sampleCount,
    positiveCount,
    negativeCount,
    predictedPositiveCount,
    truePositiveCount,
    empiricalPrecision,
  });
  verifiedDecisionStats.add(decisionStats);
  return { dataset, decisionStats };
}

/**
 * §4.4 & §8 Require verified decision history and a qualifying rule score.
 */
export function evaluateAutoMergeEligibility({
  adminEnabled = false,
  calibration = null,
  minPrecision = MIN_AUTO_MERGE_PRECISION,
  score = 0,
  ruleScore = null,
  minAutoMergeScore = 12,
  hasCannotConstraint = false,
  hasCoParticipantInteraction = false,
  breakdown = [],
  modelOnlyLift = false,
  minSamples = MIN_AUTO_MERGE_SAMPLES,
  minSampleCount = MIN_AUTO_MERGE_SAMPLES,
} = {}) {
  const reasons = [];

  const adminOk = adminEnabled === true;
  if (!adminOk) reasons.push('admin_not_enabled');

  const stats = calibration?.decisionStats ?? calibration;
  const verified = verifiedDecisionStats.has(stats);
  const minimum = Math.max(
    minimumCalibrationSamples(minSamples),
    minimumCalibrationSamples(minSampleCount),
    verified ? stats.minSamples : 0,
  );
  const sampleCountMet = verified && stats.sampleCount >= minimum && stats.predictedPositiveCount >= minimum;
  if (!sampleCountMet) reasons.push('insufficient_calibration_samples');
  const bothClassesPresent = verified && stats.positiveCount > 0 && stats.negativeCount > 0;
  if (!bothClassesPresent) reasons.push('missing_calibration_decision_classes');
  const precisionThreshold = Math.max(MIN_AUTO_MERGE_PRECISION, Number(minPrecision));
  const precisionMet = sampleCountMet && bothClassesPresent &&
    stats.truePositiveCount / stats.predictedPositiveCount >= precisionThreshold;
  if (!precisionMet) reasons.push('precision_below_threshold');

  const noCannotConstraint = !hasCannotConstraint;
  if (!noCannotConstraint) reasons.push('cannot_constraint_exists');

  const hasCoSignalInBreakdown =
    Array.isArray(breakdown) && breakdown.some((b) => b?.signal === 'co_participant_interaction');
  const noCoParticipantPenalty = !hasCoParticipantInteraction && !hasCoSignalInBreakdown;
  if (!noCoParticipantPenalty) reasons.push('homonym_co_participant_penalty');

  // Reconstruct rule-only score if not explicitly passed
  const modelAdjInBreakdown = Array.isArray(breakdown)
    ? breakdown
        .filter((b) => b?.signal === 'mid_zone_model_judge')
        .reduce((sum, b) => sum + (Number(b.weight) || 0), 0)
    : 0;
  const effectiveRuleScore =
    ruleScore !== null && ruleScore !== undefined
      ? Number(ruleScore)
      : Number(score) - modelAdjInBreakdown;

  const notModelOnlyLift = !modelOnlyLift && !(modelAdjInBreakdown > 0 && effectiveRuleScore < minAutoMergeScore);
  if (!notModelOnlyLift) reasons.push('model_verdict_cannot_trigger_auto_merge');

  const ruleScoreMet = Number.isFinite(effectiveRuleScore) && effectiveRuleScore >= minAutoMergeScore;
  if (!ruleScoreMet) reasons.push('rule_score_below_auto_merge_threshold');

  const totalScoreMet = Number.isFinite(Number(score)) && Number(score) >= minAutoMergeScore;
  if (!totalScoreMet) reasons.push('score_below_auto_merge_threshold');

  return {
    eligible: reasons.length === 0,
    reasons,
    checks: {
      adminEnabled: adminOk,
      precisionMet,
      sampleCountMet,
      bothClassesPresent,
      noCannotConstraint,
      noCoParticipantPenalty,
      notModelOnlyLift,
      ruleScoreMet,
      totalScoreMet,
    },
  };
}

function resolveSignalWeight(weights, signal, fallback) {
  if (weights && Object.prototype.hasOwnProperty.call(weights, signal)) {
    const val = Number(weights[signal]);
    if (Number.isFinite(val)) return val;
  }
  return fallback;
}

/**
 * §4.4 Explainable scoring over a candidate pair of identity profiles.
 */
export function scoreIdentityPair(profA, profB, context = {}) {
  const breakdown = [];
  const rules = [];
  const weights = context.weights || null;
  let totalScore = 0;

  const addSignal = (signal, defaultWeight, detail) => {
    const weight = resolveSignalWeight(weights, signal, defaultWeight);
    totalScore += weight;
    breakdown.push({ signal, weight, detail });
  };

  // 1. Phone match (+8)
  const matchedPhones = [...profA.phones].filter((p) => profB.phones.has(p));
  if (matchedPhones.length > 0) {
    const isRemark =
      matchedPhones.some((p) => profA.remarkPhones.has(p) || profB.remarkPhones.has(p));
    if (isRemark) rules.push('R7');
    addSignal('phone_match', DEFAULT_SIGNAL_WEIGHTS.phone_match, `手机号相同 (${matchedPhones[0]})`);
  }

  // 2. Signature / recorded email pointing to peer (+7)
  const peerEmailMatchAtoB = [...profA.signatureEmails].find((e) => profB.emails.has(e));
  const peerEmailMatchBtoA = [...profB.signatureEmails].find((e) => profA.emails.has(e));
  const sharedAnyEmail = [...profA.emails].find((e) => profB.emails.has(e));
  if (peerEmailMatchAtoB || peerEmailMatchBtoA || sharedAnyEmail) {
    const emailVal = peerEmailMatchAtoB || peerEmailMatchBtoA || sharedAnyEmail;
    if (peerEmailMatchAtoB || peerEmailMatchBtoA) rules.push('R8');
    addSignal('signature_or_email_match', DEFAULT_SIGNAL_WEIGHTS.signature_or_email_match, `签名/记录邮箱指向同一地址 (${emailVal})`);
  }

  // 3. Name comparison (+3 / +2 / +0.5 / -4)
  const nameCmp = compareNames(profA, profB);
  if (nameCmp.weight !== 0) {
    const nameSignal = `name_${nameCmp.tier}`;
    addSignal(nameSignal, nameCmp.weight, nameCmp.detail);
  }

  // 4. Company / domain / affiliation comparison (+3 / -3 / -1.5)
  const companyCmp = compareCompanies(profA, profB);
  if (companyCmp.weight !== 0) {
    const companySignal = companyCmp.match
      ? 'company_match'
      : companyCmp.nonOverlapping
        ? 'company_conflict_non_overlapping'
        : 'company_conflict';
    addSignal(companySignal, companyCmp.weight, companyCmp.detail);
  }

  // 5. Title match (+1)
  const matchedTitle = [...profA.titles].find((t) => profB.titles.has(t));
  if (matchedTitle) {
    addSignal('title_match', DEFAULT_SIGNAL_WEIGHTS.title_match, `职位一致 (${matchedTitle})`);
  }

  // 6. Same project or same email thread (+1.5)
  const sharedProjects = [...profA.projectIds].filter((p) => profB.projectIds.has(p));
  const sharedThreads = [...profA.threadIds].filter((t) => profB.threadIds.has(t));
  if (sharedProjects.length > 0 || sharedThreads.length > 0) {
    const parts = [];
    if (sharedProjects.length > 0) parts.push(`同项目 (${sharedProjects[0]})`);
    if (sharedThreads.length > 0) parts.push(`同邮件线程 (${sharedThreads[0]})`);
    addSignal('same_project_or_thread', DEFAULT_SIGNAL_WEIGHTS.same_project_or_thread, parts.join('、'));
  }

  // 7. P2 Content continuity signal (+2)
  if (context.contentContinuity) {
    const detail =
      context.contentContinuityDetail ||
      (typeof context.contentContinuity === 'object' ? context.contentContinuity.detail : null) ||
      '跨渠道内容衔接（邮件与 IM 近期追问同一事项）';
    addSignal('content_continuity', DEFAULT_SIGNAL_WEIGHTS.content_continuity, detail);
  }

  // 8. Strong negative signal: co-participants interacting in the SAME email or SAME group chat (-6)
  if (context.coParticipantInteraction) {
    addSignal(
      'co_participant_interaction',
      DEFAULT_SIGNAL_WEIGHTS.co_participant_interaction,
      context.coParticipantDetail || '两个账号在同一封邮件或同一群对话中作为不同参与者互动',
    );
  }

  return {
    score: Number(totalScore.toFixed(2)),
    breakdown,
    rules,
    recallReasons: context.recallReasons || [],
  };
}

function addToBucket(map, key, identityId) {
  if (!key) return;
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(identityId);
}

function normalizeContinuityPairs(continuityPairs) {
  const map = new Map();
  if (!continuityPairs) return map;
  if (continuityPairs instanceof Map) {
    for (const [k, v] of continuityPairs.entries()) {
      const parts = String(k).split('::');
      const key = parts.length === 2 ? orderedPair(parts[0], parts[1]).join('::') : String(k);
      map.set(key, v);
    }
    return map;
  }
  if (Array.isArray(continuityPairs)) {
    for (const item of continuityPairs) {
      if (!item) continue;
      if (item.pairKey) {
        const parts = String(item.pairKey).split('::');
        const key = parts.length === 2 ? orderedPair(parts[0], parts[1]).join('::') : String(item.pairKey);
        map.set(key, item);
      } else if (item.identityA && item.identityB) {
        const [a, b] = orderedPair(item.identityA, item.identityB);
        map.set(`${a}::${b}`, item);
      }
    }
    return map;
  }
  if (typeof continuityPairs === 'object') {
    for (const [k, v] of Object.entries(continuityPairs)) {
      const parts = String(k).split('::');
      const key = parts.length === 2 ? orderedPair(parts[0], parts[1]).join('::') : String(k);
      map.set(key, v);
    }
  }
  return map;
}

function loadIdentityScoringState(store, pinyinMap) {
  const db = store.db;
  const vaultDir = store.vaultDir;

  // Load all group members for conflict checks and score eligible accounts.
  const identities = db.prepare(`SELECT * FROM identity ORDER BY id ASC`).all();
  const identById = new Map(identities.map((i) => [i.id, i]));
  const linkRows = db.prepare(
    `SELECT identity_id, person_id, status FROM identity_link WHERE status IN ('auto', 'confirmed')`,
  ).all();

  const personActiveIdentities = new Map();
  for (const row of linkRows) {
    const pid = store.resolvePersonId(row.person_id);
    if (!pid) continue;
    const ident = identById.get(row.identity_id);
    if (!ident) continue;
    ident.resolvedPersonId = pid;
    let set = personActiveIdentities.get(pid);
    if (!set) {
      set = new Set();
      personActiveIdentities.set(pid, set);
    }
    set.add(ident.id);
  }

  const linkedIdentities = identities.filter((i) => Boolean(i.resolvedPersonId));

  // Load cannot constraints & rejected pairs
  const cannotPairs = new Set();
  for (const row of db.prepare(`SELECT identity_a, identity_b FROM link_constraint WHERE type = 'cannot'`).all()) {
    const [a, b] = orderedPair(row.identity_a, row.identity_b);
    cannotPairs.add(`${a}::${b}`);
  }
  const rejectedPairs = new Set();
  for (const row of db.prepare(
    `SELECT il.identity_id, il.person_id FROM identity_link il WHERE il.status = 'rejected'`,
  ).all()) {
    const pid = store.resolvePersonId(row.person_id);
    if (pid) rejectedPairs.add(`${row.identity_id}::${pid}`);
  }

  // Load organization & affiliation context
  const domainToOrg = new Map();
  const nameToOrg = new Map();
  const orgNames = new Map();
  for (const org of db.prepare(`SELECT * FROM organization`).all()) {
    const normOrgName = normalizeCompany(org.name);
    if (normOrgName) {
      orgNames.set(org.id, normOrgName);
      nameToOrg.set(normOrgName, org.id);
    }
    for (const dom of safeParseJson(org.domains_json) || []) {
      const cleanDom = String(dom || '').trim().toLowerCase();
      if (cleanDom && !isPublicEmailDomain(cleanDom)) {
        domainToOrg.set(cleanDom, org.id);
      }
    }
    for (const alias of safeParseJson(org.aliases_json) || []) {
      const cleanAlias = normalizeCompany(alias);
      if (cleanAlias) nameToOrg.set(cleanAlias, org.id);
    }
  }

  const personAffiliations = new Map();
  for (const aff of db.prepare(`SELECT * FROM affiliation`).all()) {
    const pid = store.resolvePersonId(aff.person_id);
    if (!pid) continue;
    const list = personAffiliations.get(pid) || [];
    list.push({
      organizationId: aff.organization_id,
      title: aff.title || '',
      validFrom: aff.valid_from || null,
      validTo: aff.valid_to || null,
    });
    personAffiliations.set(pid, list);
  }
  const orgContext = { domainToOrg, nameToOrg, orgNames, personAffiliations };

  // Load identity_attr grouped by identity_id
  const attrsByIdent = new Map();
  for (const attr of db.prepare(`SELECT * FROM identity_attr`).all()) {
    const list = attrsByIdent.get(attr.identity_id) || [];
    list.push(attr);
    attrsByIdent.set(attr.identity_id, list);
  }

  // Load source_version + connections + mail clues + vault metadata for threads, chats, projects & interactions
  const connRows = db.prepare(`SELECT id, channel, scope_json FROM connection`).all();
  const connById = new Map(connRows.map((c) => [c.id, { ...c, scope: safeParseJson(c.scope_json) || {} }]));

  const mailClueBySvId = new Map();
  for (const clue of db.prepare(`SELECT * FROM source_mail_clue`).all()) {
    mailClueBySvId.set(clue.source_version_id, {
      ...clue,
      references: safeParseJson(clue.references_json) || [],
    });
  }

  const extraByIdent = new Map();
  const getExtra = (identId) => {
    let e = extraByIdent.get(identId);
    if (!e) {
      e = { projectIds: new Set(), threadIds: new Set(), chatIds: new Set() };
      extraByIdent.set(identId, e);
    }
    return e;
  };

  // Build union-find over email Message-ID / In-Reply-To / References so threads share one root ID
  const threadParent = new Map();
  const findThreadRoot = (msgId) => {
    let cur = msgId;
    while (threadParent.has(cur) && threadParent.get(cur) !== cur) {
      cur = threadParent.get(cur);
    }
    return cur;
  };
  const unionThreadIds = (ids) => {
    const clean = ids.map((x) => String(x || '').replace(/^[<\s]+|[>\s]+$/g, '').toLowerCase()).filter(Boolean);
    if (clean.length === 0) return null;
    for (const id of clean) {
      if (!threadParent.has(id)) threadParent.set(id, id);
    }
    const root = findThreadRoot(clean[0]);
    for (let i = 1; i < clean.length; i += 1) {
      threadParent.set(findThreadRoot(clean[i]), root);
    }
    return root;
  };

  // Lookup map: normalized email -> identity IDs (for matching To/Cc co-participants on emails)
  const emailToIdentIds = new Map();
  const nativeIdToIdentIds = new Map();
  for (const ident of linkedIdentities) {
    addToBucket(nativeIdToIdentIds, ident.native_id, ident.id);
    if (ident.channel === 'email') {
      addToBucket(emailToIdentIds, normalizeEmail(ident.native_id), ident.id);
    }
    for (const attr of attrsByIdent.get(ident.id) || []) {
      if (attr.type === 'email') {
        addToBucket(emailToIdentIds, normalizeEmail(attr.raw_value || attr.norm_value), ident.id);
      }
    }
  }

  const svRows = db.prepare(`SELECT * FROM source_version WHERE retracted = 0`).all();
  const emailThreadsForSv = [];
  const chatParticipants = new Map(); // chatKey -> Set<identityId>
  const coParticipantPairs = new Map(); // `${idA}::${idB}` -> detail string

  const recordCoParticipants = (identIds, detail) => {
    const uniq = [...new Set(identIds)].filter((id) => identById.has(id)).sort();
    for (let i = 0; i < uniq.length; i += 1) {
      for (let j = i + 1; j < uniq.length; j += 1) {
        const key = `${uniq[i]}::${uniq[j]}`;
        if (!coParticipantPairs.has(key)) {
          coParticipantPairs.set(key, detail);
        }
      }
    }
  };

  for (const sv of svRows) {
    if (!sv.sender_identity_id) continue;
    const extra = getExtra(sv.sender_identity_id);
    if (sv.project_id) extra.projectIds.add(sv.project_id);

    let vaultMeta = null;
    if (vaultDir && sv.file_path) {
      try {
        const rawJson = JSON.parse(readFileSync(join(vaultDir, sv.file_path), 'utf8'));
        vaultMeta = rawJson?.metadata || null;
      } catch {
        vaultMeta = null;
      }
    }

    const clue = mailClueBySvId.get(sv.id);
    const conn = connById.get(sv.connection_id);

    if (sv.channel === 'email' || sv.channel === 'msgraph') {
      const msgId = clue?.message_id || vaultMeta?.messageIdNormalized || vaultMeta?.messageId || null;
      const inReplyTo = clue?.in_reply_to || vaultMeta?.inReplyTo || null;
      const refs = clue?.references || vaultMeta?.references || [];
      const convId = vaultMeta?.conversationId || null;
      const allThreadIds = [msgId, inReplyTo, ...refs, convId ? `conv:${convId}` : null].filter(Boolean);

      if (allThreadIds.length > 0) {
        unionThreadIds(allThreadIds);
        emailThreadsForSv.push({ senderIdentityId: sv.sender_identity_id, seedId: allThreadIds[0] });
      }

      // Detect co-participants on the same email (From / To / Cc) -> -6 negative signal
      const participantEmails = new Set();
      if (clue?.from_address) participantEmails.add(normalizeEmail(clue.from_address));
      for (const field of ['from', 'to', 'cc', 'replyTo']) {
        const list = vaultMeta?.[field];
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
          const addr = typeof entry === 'string' ? entry : entry?.address || entry?.emailAddress?.address;
          const ne = normalizeEmail(addr);
          if (ne) participantEmails.add(ne);
        }
      }

      const emailParticipants = new Set([sv.sender_identity_id]);
      for (const pe of participantEmails) {
        for (const id of emailToIdentIds.get(pe) || []) {
          emailParticipants.add(id);
        }
      }
      if (emailParticipants.size >= 2) {
        recordCoParticipants(
          [...emailParticipants],
          `同一封邮件 (${sv.native_id}) 中的不同收发/抄送参与者`,
        );
      }
    } else {
      // Feishu / WeCom / group chat
      const chatId =
        vaultMeta?.chatId ||
        vaultMeta?.chat_id ||
        vaultMeta?.roomid ||
        vaultMeta?.roomId ||
        conn?.scope?.chatId ||
        conn?.scope?.chat_id ||
        conn?.scope?.roomId ||
        (sv.channel === 'feishu' ? `conn:${sv.connection_id}` : null);

      if (chatId) {
        extra.chatIds.add(chatId);
        addToBucket(chatParticipants, chatId, sv.sender_identity_id);

        // Also check @mentions / tolist in the same message
        if (Array.isArray(vaultMeta?.tolist)) {
          for (const targetNative of vaultMeta.tolist) {
            for (const tid of nativeIdToIdentIds.get(String(targetNative)) || []) {
              addToBucket(chatParticipants, chatId, tid);
            }
          }
        }
        if (Array.isArray(vaultMeta?.mentions)) {
          for (const m of vaultMeta.mentions) {
            const targetNative = m?.id?.open_id || m?.open_id || m?.id || null;
            if (targetNative) {
              for (const tid of nativeIdToIdentIds.get(String(targetNative)) || []) {
                addToBucket(chatParticipants, chatId, tid);
              }
            }
          }
        }
      } else if (Array.isArray(vaultMeta?.tolist) && vaultMeta.tolist.length > 0) {
        // Direct WeCom message without roomid: sender & explicit tolist recipients are distinct participants
        const dmParticipants = [sv.sender_identity_id];
        for (const targetNative of vaultMeta.tolist) {
          for (const tid of nativeIdToIdentIds.get(String(targetNative)) || []) {
            dmParticipants.push(tid);
          }
        }
        if (dmParticipants.length >= 2) {
          recordCoParticipants(dmParticipants, `同一企微对话 (${sv.native_id}) 中的收发参与者`);
        }
      }
    }
  }

  for (const item of emailThreadsForSv) {
    const root = findThreadRoot(
      String(item.seedId).replace(/^[<\s]+|[>\s]+$/g, '').toLowerCase(),
    );
    if (root) getExtra(item.senderIdentityId).threadIds.add(root);
  }

  for (const [chatId, members] of chatParticipants.entries()) {
    if (members.size >= 2) {
      recordCoParticipants([...members], `同一群聊 (${chatId}) 中作为不同参与者互动`);
    }
  }

  // Build normalized identity profiles
  const profiles = new Map();
  for (const ident of linkedIdentities) {
    if (ident.kind === 'bot' || ident.kind === 'shared') continue;
    const prof = buildIdentityProfile(
      ident,
      attrsByIdent.get(ident.id) || [],
      getExtra(ident.id),
      orgContext,
      pinyinMap,
    );
    profiles.set(ident.id, prof);
  }

  const isPersonPairBlocked = (personIdA, personIdB) => {
    const setA = personActiveIdentities.get(personIdA) || new Set();
    const setB = personActiveIdentities.get(personIdB) || new Set();
    for (const a of setA) {
      for (const b of setB) {
        const [x, y] = orderedPair(a, b);
        if (cannotPairs.has(`${x}::${y}`)) return true;
      }
      if (rejectedPairs.has(`${a}::${personIdB}`)) return true;
    }
    for (const b of setB) {
      if (rejectedPairs.has(`${b}::${personIdA}`)) return true;
    }
    return false;
  };

  return { identById, personActiveIdentities, profiles, coParticipantPairs, isPersonPairBlocked };
}

function isDelegatePair(profA, profB) {
  return profA.delegateForTargets.has(profB.identity.native_id) ||
    profB.delegateForTargets.has(profA.identity.native_id);
}

function scoreCandidatePair(profA, profB, weights, contInfo, coDetail, recallReasons = []) {
  return scoreIdentityPair(profA, profB, {
    weights,
    contentContinuity: contInfo,
    contentContinuityDetail: contInfo?.detail,
    coParticipantInteraction: Boolean(coDetail),
    coParticipantDetail: coDetail,
    recallReasons,
  });
}

function currentContinuityForPair(db, continuity, identityA, identityB) {
  if (!continuity?.earlierSourceId || !continuity?.laterSourceId) return null;
  const source = db.prepare(
    `SELECT sv.sender_identity_id, sv.content_hash FROM source_version sv
     JOIN connection c ON c.id = sv.connection_id AND c.status = 'active'
     WHERE sv.id = ? AND sv.retracted = 0`,
  );
  const earlier = source.get(continuity.earlierSourceId);
  const later = source.get(continuity.laterSourceId);
  if (!earlier || !later ||
      earlier.content_hash !== continuity.earlierContentHash ||
      later.content_hash !== continuity.laterContentHash) return null;
  const [a, b] = orderedPair(earlier.sender_identity_id, later.sender_identity_id);
  return a === identityA && b === identityB ? continuity : null;
}

// The existing store merge opens its own transaction. This write uses the same
// changes while the scoring and conflict checks hold the SQLite write lock.
function writeHighConfidenceMerge(db, {
  targetPersonId, sourcePersonId, targetGroup, sourceGroup, ruleScore, empiricalPrecision, nowMs,
}) {
  const timestamp = new Date(nowMs).toISOString();
  const actor = 'system:high_confidence_auto_merge';
  const reason = `high_confidence_auto_merge(ruleScore=${ruleScore},precision=${empiricalPrecision})`;
  const movedIdentities = [...sourceGroup];
  const evidence = JSON.stringify({ mergedFrom: sourcePersonId, reason });
  const removeLink = db.prepare(
    `DELETE FROM identity_link WHERE identity_id = ? AND status IN ('auto', 'confirmed')`,
  );
  const moveLink = db.prepare(
    `INSERT INTO identity_link (identity_id, person_id, status, method, score, evidence, decided_by, decided_at, version)
     VALUES (?, ?, 'confirmed', 'user', 1.0, ?, ?, ?, 1)
     ON CONFLICT(identity_id, person_id) DO UPDATE SET
       status = 'confirmed',
       method = 'user',
       decided_by = excluded.decided_by,
       decided_at = excluded.decided_at,
       version = identity_link.version + 1`,
  );
  for (const identityId of movedIdentities) {
    removeLink.run(identityId);
    moveLink.run(identityId, targetPersonId, evidence, actor, timestamp);
  }

  db.prepare(`DELETE FROM identity_link WHERE person_id = ? AND status = 'suggested'`).run(sourcePersonId);
  const removeSuggestion = db.prepare(
    `DELETE FROM identity_link WHERE identity_id = ? AND person_id = ? AND status = 'suggested'`,
  );
  for (const id of targetGroup) removeSuggestion.run(id, targetPersonId);
  db.prepare(`UPDATE person SET merged_into = ? WHERE id = ? OR merged_into = ?`)
    .run(targetPersonId, sourcePersonId, sourcePersonId);
  db.prepare(`UPDATE work_item SET person_id = ?, status = 'stale', updated_at = ? WHERE person_id = ?`)
    .run(targetPersonId, timestamp, sourcePersonId);
  const payload = JSON.stringify({ targetPersonId, sourcePersonId, movedIdentities, reason });
  db.prepare(`INSERT INTO identity_event (id, event_type, actor, payload_json, created_at) VALUES (?, 'merge', ?, ?, ?)`)
    .run(`iev_${randomUUID().slice(0, 12)}`, actor, payload, timestamp);
}

function tryHighConfidenceAutoMerge(store, candidate, criteria, { weights, continuityMap, pinyinMap, nowMs, minScore }) {
  return withImmediateTransaction(store.db, () => {
    const { decisionStats } = collectIdentityCalibrationData(store, criteria.minSampleCount);
    if (!evaluateAutoMergeEligibility({
      ...criteria,
      calibration: decisionStats,
      score: candidate.score,
      ruleScore: candidate.ruleScore,
    }).eligible) return null;

    const current = loadIdentityScoringState(store, pinyinMap);
    const [idA, idB] = orderedPair(candidate.identityId, candidate.targetIdentityId);
    const profA = current.profiles.get(idA);
    const profB = current.profiles.get(idB);
    if (!profA || !profB || isDelegatePair(profA, profB)) return null;

    const sourcePersonId = current.profiles.get(candidate.identityId).personId;
    const targetPersonId = current.profiles.get(candidate.targetIdentityId).personId;
    if (sourcePersonId === targetPersonId ||
        sourcePersonId !== store.resolvePersonId(candidate.candidatePersonId) ||
        targetPersonId !== store.resolvePersonId(candidate.personId)) return null;
    if (current.isPersonPairBlocked(targetPersonId, sourcePersonId)) return null;

    const targetGroup = current.personActiveIdentities.get(targetPersonId);
    const sourceGroup = current.personActiveIdentities.get(sourcePersonId);
    for (const a of targetGroup) {
      for (const b of sourceGroup) {
        if (current.coParticipantPairs.has(orderedPair(a, b).join('::'))) return null;
      }
    }

    const contInfo = currentContinuityForPair(store.db, continuityMap.get(`${idA}::${idB}`), idA, idB);
    const scored = scoreCandidatePair(profA, profB, weights, contInfo);
    const score = Number((scored.score + Math.min(0, candidate.evidence.modelJudge?.scoreAdjustment ?? 0)).toFixed(2));
    const eligibility = evaluateAutoMergeEligibility({
      ...criteria,
      calibration: decisionStats,
      score,
      ruleScore: scored.score,
      breakdown: scored.breakdown,
    });
    if (!eligibility.eligible || score < minScore) return null;
    writeHighConfidenceMerge(store.db, {
      targetPersonId, sourcePersonId, targetGroup, sourceGroup,
      ruleScore: scored.score, empiricalPrecision: decisionStats.empiricalPrecision, nowMs,
    });
    return { targetPersonId, sourcePersonId, identityId: candidate.identityId, score, ruleScore: scored.score };
  });
}

/**
 * §4.2-4.4 Run candidate recall, authoritative exclusions, explainable scoring,
 * and write top-ranked suggestions idempotently into identity_link.
 * Optional P2 hooks: weights, continuityPairs, midZoneJudge, midZoneRange, highConfidenceAutoMerge.
 */
export function recomputeIdentitySuggestions(
  store,
  {
    weeklyCap = 5,
    minScore = 6,
    pinyinMap = null,
    nowMs = Date.now(),
    weights = null,
    continuityPairs = null,
    midZoneJudge = null,
    midZoneRange = null,
    highConfidenceAutoMerge = null,
  } = {},
) {
  const db = store.db;
  const { identById, personActiveIdentities, profiles, coParticipantPairs, isPersonPairBlocked } =
    loadIdentityScoringState(store, pinyinMap);

  // Load person metadata & open work item counts for impact ranking
  const personRows = db.prepare(`SELECT * FROM person WHERE merged_into IS NULL`).all();
  const personById = new Map(personRows.map((p) => [p.id, p]));
  const openWorkItemCounts = new Map();
  for (const row of db.prepare(
    `SELECT person_id, COUNT(*) AS c FROM work_item WHERE status IN ('published', 'pending_verification') AND person_id IS NOT NULL GROUP BY person_id`,
  ).all()) {
    const pid = store.resolvePersonId(row.person_id);
    if (pid) openWorkItemCounts.set(pid, (openWorkItemCounts.get(pid) || 0) + row.c);
  }

  // §4.2 Inverted-index Candidate Recall (avoid global O(N^2) comparison)
  const buckets = new Map();
  const addBucket = (bucketName, identId) => {
    addToBucket(buckets, bucketName, identId);
  };

  for (const prof of profiles.values()) {
    const id = prof.identity.id;
    for (const e of prof.emails) addBucket(`email:${e}`, id);
    for (const p of prof.phones) addBucket(`phone:${p}`, id);
    for (const nk of prof.recallNameKeys) addBucket(`name:${nk}`, id);

    // Same company AND same surname
    for (const co of prof.companyTokens) {
      for (const sk of prof.surnameKeys) {
        addBucket(`co_sur:${co}::${sk}`, id);
      }
    }
    for (const dom of prof.domains) {
      for (const sk of prof.surnameKeys) {
        addBucket(`dom_sur:${dom}::${sk}`, id);
      }
    }

    // Same project, thread, or chat
    for (const proj of prof.projectIds) addBucket(`project:${proj}`, id);
    for (const th of prof.threadIds) addBucket(`thread:${th}`, id);
    for (const ch of prof.chatIds) addBucket(`chat:${ch}`, id);
  }

  const candidatePairs = new Map(); // `${idA}::${idB}` -> Set<recallReason>
  for (const [bucketKey, memberSet] of buckets.entries()) {
    if (memberSet.size < 2) continue;
    const reason = bucketKey.split(':')[0];
    const members = [...memberSet].sort();
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        const pairKey = `${members[i]}::${members[j]}`;
        let reasons = candidatePairs.get(pairKey);
        if (!reasons) {
          reasons = new Set();
          candidatePairs.set(pairKey, reasons);
        }
        reasons.add(reason);
      }
    }
  }

  const continuityMap = normalizeContinuityPairs(continuityPairs);
  for (const pairKey of continuityMap.keys()) {
    const [idA, idB] = pairKey.split('::');
    if (!profiles.has(idA) || !profiles.has(idB)) continue;
    let reasons = candidatePairs.get(pairKey);
    if (!reasons) {
      reasons = new Set();
      candidatePairs.set(pairKey, reasons);
    }
    reasons.add('content_continuity');
  }

  // Evaluate candidate pairs and collapse to best candidate per distinct (personA, personB) pair
  const bestByPersonPair = new Map();
  let evaluatedPairs = 0;
  let skippedPairs = 0;

  const midMin = Number.isFinite(Number(midZoneRange?.min)) ? Number(midZoneRange.min) : Math.max(0, minScore - 3);
  const midMax = Number.isFinite(Number(midZoneRange?.max)) ? Number(midZoneRange.max) : minScore + 2;

  for (const [pairKey, recallSet] of candidatePairs.entries()) {
    const [idA, idB] = pairKey.split('::');
    const profA = profiles.get(idA);
    const profB = profiles.get(idB);
    if (!profA || !profB) continue;
    if (profA.personId === profB.personId) continue;

    evaluatedPairs += 1;

    // Authoritative exclusions: R4 delegate, cannot constraints, rejected links
    if (isDelegatePair(profA, profB) || isPersonPairBlocked(profA.personId, profB.personId)) {
      skippedPairs += 1;
      continue;
    }

    const coDetail = coParticipantPairs.get(pairKey);
    const contInfo = continuityMap.get(pairKey) || null;
    const scored = scoreCandidatePair(profA, profB, weights, contInfo, coDetail, [...recallSet]);

    const ruleScore = scored.score;
    let effectiveScore = ruleScore;
    let modelJudgeResult = null;

    if (midZoneJudge && ruleScore >= midMin && ruleScore <= midMax) {
      let rawJudge = null;
      if (typeof midZoneJudge === 'function') {
        rawJudge = midZoneJudge({ pairKey, profA, profB, scored, store });
      } else if (midZoneJudge instanceof Map) {
        rawJudge = midZoneJudge.get(pairKey) || null;
      } else if (typeof midZoneJudge === 'object') {
        rawJudge = midZoneJudge[pairKey] || null;
      }

      if (rawJudge && typeof rawJudge === 'object') {
        const verdict = ['same', 'different', 'unknown'].includes(rawJudge.verdict) ? rawJudge.verdict : 'unknown';
        let adj = Number(rawJudge.scoreAdjustment ?? 0);
        if (Number.isFinite(adj) && verdict === 'same' && adj > 0) {
          adj = Math.min(2.5, Math.max(1.5, adj));
        } else if (Number.isFinite(adj) && verdict === 'different' && adj < 0) {
          adj = Math.max(-3.0, Math.min(-2.0, adj));
        } else {
          adj = 0;
        }
        effectiveScore = Number((ruleScore + adj).toFixed(2));
        if (adj !== 0) {
          scored.breakdown.push({
            signal: 'mid_zone_model_judge',
            weight: adj,
            detail: `中间区模型辅助判断 (${verdict}${rawJudge.mode === 'attributes_only' ? '，仅属性模式' : ''})`,
          });
        }
        modelJudgeResult = {
          verdict,
          scoreAdjustment: adj,
          supporting: Array.isArray(rawJudge.supporting) ? rawJudge.supporting : [],
          conflicting: Array.isArray(rawJudge.conflicting) ? rawJudge.conflicting : [],
          question_for_user: rawJudge.question_for_user || '',
          mode: rawJudge.mode || 'attributes_only',
          canAutoMerge: false,
        };
      }
    }

    if (effectiveScore < minScore) {
      skippedPairs += 1;
      continue;
    }

    // Choose canonical direction: prefer linking smaller/newer person's identity onto established/priority target person
    const pA = personById.get(profA.personId);
    const pB = personById.get(profB.personId);
    const rankPerson = (p, prof) => {
      let r = 0;
      if (p?.is_self) r += 1000;
      if (p?.priority === 'high') r += 500;
      r += (personActiveIdentities.get(p?.id)?.size || 1) * 20;
      if (prof.identity.channel === 'email') r += 5;
      r += Math.min(prof.identity.message_count || 0, 100) * 0.1;
      return r;
    };

    const aIsTarget = rankPerson(pA, profA) >= rankPerson(pB, profB);
    const targetPersonId = aIsTarget ? profA.personId : profB.personId;
    const candidateIdentity = aIsTarget ? profB.identity : profA.identity;
    const targetIdentity = aIsTarget ? profA.identity : profB.identity;
    const candidatePersonId = aIsTarget ? profB.personId : profA.personId;

    const [px, py] = orderedPair(profA.personId, profB.personId);
    const ppKey = `${px}::${py}`;

    const priorityBoost = (pA?.priority === 'high' || pB?.priority === 'high' || pA?.is_self || pB?.is_self) ? 1 : 0;
    const openWorkItems = (openWorkItemCounts.get(profA.personId) || 0) + (openWorkItemCounts.get(profB.personId) || 0);
    const totalMessages = (profA.identity.message_count || 0) + (profB.identity.message_count || 0);
    const ruleBoost = scored.rules.includes('R7') ? 2 : scored.rules.includes('R8') ? 1 : 0;

    const entry = {
      identityId: candidateIdentity.id,
      personId: targetPersonId,
      candidatePersonId,
      targetIdentityId: targetIdentity.id,
      score: effectiveScore,
      ruleScore,
      hasCoParticipantInteraction: Boolean(coDetail),
      priorityBoost,
      hasOpenWorkItem: openWorkItems > 0 ? 1 : 0,
      openWorkItems,
      totalMessages,
      ruleBoost,
      evidence: {
        totalScore: effectiveScore,
        ruleScore,
        threshold: minScore,
        breakdown: scored.breakdown,
        recallReasons: scored.recallReasons,
        rules: scored.rules,
        ...(modelJudgeResult ? { modelJudge: modelJudgeResult } : {}),
        ...(contInfo ? { contentContinuity: contInfo } : {}),
        targetIdentityId: targetIdentity.id,
        targetChannel: targetIdentity.channel,
        targetNativeId: targetIdentity.native_id,
        candidateIdentityId: candidateIdentity.id,
        candidateChannel: candidateIdentity.channel,
        candidateNativeId: candidateIdentity.native_id,
        candidatePersonId,
        openWorkItems,
        totalMessages,
      },
    };

    const existingBest = bestByPersonPair.get(ppKey);
    if (!existingBest || entry.score > existingBest.score) {
      bestByPersonPair.set(ppKey, entry);
    }
  }

  // Sort by §5 impact order: priority contact -> R7/R8 -> open work items -> message count -> score
  const rankedCandidates = [...bestByPersonPair.values()].sort((a, b) => {
    if (b.priorityBoost !== a.priorityBoost) return b.priorityBoost - a.priorityBoost;
    if (b.hasOpenWorkItem !== a.hasOpenWorkItem) return b.hasOpenWorkItem - a.hasOpenWorkItem;
    if (b.ruleBoost !== a.ruleBoost) return b.ruleBoost - a.ruleBoost;
    if (b.totalMessages !== a.totalMessages) return b.totalMessages - a.totalMessages;
    return b.score - a.score;
  });

  // Clean up any stale/invalid suggested links (e.g. bot/shared, same-person after merge, or blocked by cannot constraint)
  const existingSuggestedRows = db.prepare(
    `SELECT il.identity_id, il.person_id, i.kind AS ident_kind
     FROM identity_link il
     JOIN identity i ON i.id = il.identity_id
     WHERE il.status = 'suggested'`,
  ).all();

  for (const row of existingSuggestedRows) {
    const targetPid = store.resolvePersonId(row.person_id);
    const currentIdent = identById.get(row.identity_id);
    const invalid =
      row.ident_kind === 'bot' ||
      row.ident_kind === 'shared' ||
      !targetPid ||
      !currentIdent ||
      currentIdent.resolvedPersonId === targetPid ||
      isPersonPairBlocked(currentIdent.resolvedPersonId, targetPid);
    if (invalid) {
      db.prepare(`DELETE FROM identity_link WHERE identity_id = ? AND person_id = ? AND status = 'suggested'`)
        .run(row.identity_id, row.person_id);
    }
  }

  // Respect existing suggested links (idempotency) and weeklyCap
  const existingSuggestedCount = db.prepare(
    `SELECT COUNT(*) AS c FROM identity_link il
     JOIN person p ON p.id = il.person_id
     WHERE il.status = 'suggested' AND p.merged_into IS NULL`,
  ).get().c;

  const effectiveCap = weeklyCap == null || weeklyCap === Infinity ? Infinity : Math.max(0, Number(weeklyCap));
  let activeCount = existingSuggestedCount;
  let createdCount = 0;
  let updatedCount = 0;
  const autoMerged = [];
  const minAutoScore = Number(highConfidenceAutoMerge?.minAutoMergeScore);
  const autoMergeCriteria = highConfidenceAutoMerge?.adminEnabled === true
    ? {
        adminEnabled: true,
        minAutoMergeScore: Number.isFinite(minAutoScore) && minAutoScore > 0 ? minAutoScore : 12,
        minPrecision: highConfidenceAutoMerge.minPrecision ?? MIN_AUTO_MERGE_PRECISION,
        minSampleCount: Math.max(
          minimumCalibrationSamples(highConfidenceAutoMerge.minSampleCount),
          minimumCalibrationSamples(highConfidenceAutoMerge.minSamples),
          minimumCalibrationSamples(highConfidenceAutoMerge.calibrationMinSamples),
        ),
      }
    : null;

  for (const cand of rankedCandidates) {
    if (autoMergeCriteria && !cand.hasCoParticipantInteraction &&
        cand.ruleScore >= autoMergeCriteria.minAutoMergeScore && cand.score >= autoMergeCriteria.minAutoMergeScore) {
      const merged = tryHighConfidenceAutoMerge(store, cand, autoMergeCriteria, {
        weights, continuityMap, pinyinMap, nowMs, minScore,
      });
      if (merged) {
        autoMerged.push(merged);
        continue;
      }
    }

    const existingRow = db.prepare(
      `SELECT status FROM identity_link WHERE identity_id = ? AND person_id = ?`,
    ).get(cand.identityId, cand.personId);

    const reverseRow = db.prepare(
      `SELECT status FROM identity_link WHERE identity_id = ? AND person_id = ?`,
    ).get(cand.targetIdentityId, cand.candidatePersonId);

    if (reverseRow && reverseRow.status === 'suggested') {
      // Refresh existing reverse direction without creating duplicates
      store.suggestIdentityLink({
        identityId: cand.targetIdentityId,
        personId: cand.candidatePersonId,
        method: 'score',
        score: cand.score,
        evidence: cand.evidence,
      });
      updatedCount += 1;
      continue;
    }

    if (existingRow) {
      if (existingRow.status === 'suggested') {
        store.suggestIdentityLink({
          identityId: cand.identityId,
          personId: cand.personId,
          method: 'score',
          score: cand.score,
          evidence: cand.evidence,
        });
        updatedCount += 1;
      }
      continue;
    }

    if (activeCount >= effectiveCap) {
      continue;
    }

    const res = store.suggestIdentityLink({
      identityId: cand.identityId,
      personId: cand.personId,
      method: 'score',
      score: cand.score,
      evidence: cand.evidence,
    });
    if (res.created) {
      createdCount += 1;
      activeCount += 1;
    }
  }

  return {
    ok: true,
    weeklyCap: effectiveCap === Infinity ? null : effectiveCap,
    minScore,
    evaluatedPairs,
    skippedPairs,
    qualifiedPairs: rankedCandidates.length,
    createdCount,
    updatedCount,
    autoMergedCount: autoMerged.length,
    autoMerged,
    suggestions: store.listIdentitySuggestions({
      weeklyCap: effectiveCap === Infinity ? null : effectiveCap,
    }),
  };
}

/**
 * §5 Cold-start key contacts:
 * Top contacts by interaction frequency in the last `days` (default 90 days, limit 20).
 */
export function computeColdStartContacts(
  store,
  { days = 90, limit = 20, nowMs } = {},
) {
  const db = store.db;
  const safeDays = Math.max(1, Number(days) || 90);
  const safeLimit = Math.max(1, Number(limit) || 20);

  let anchorMs = nowMs !== undefined && nowMs !== null ? Number(nowMs) : Date.now();
  if (nowMs === undefined || nowMs === null) {
    const maxRow = db.prepare(`SELECT MAX(occurred_at) AS max_at FROM source_version WHERE retracted = 0`).get();
    const maxMs = maxRow?.max_at ? Date.parse(maxRow.max_at) : NaN;
    if (Number.isFinite(maxMs) && maxMs < anchorMs - safeDays * 86_400_000) {
      anchorMs = maxMs;
    }
  }

  const cutoffIso = new Date(anchorMs - safeDays * 86_400_000).toISOString();

  const people = db.prepare(
    `SELECT * FROM person WHERE merged_into IS NULL AND is_self = 0`,
  ).all();

  const contacts = [];
  for (const p of people) {
    const identities = db.prepare(
      `SELECT i.*
       FROM identity_link il
       JOIN identity i ON i.id = il.identity_id
       WHERE il.person_id = ? AND il.status IN ('auto', 'confirmed') AND i.kind NOT IN ('bot', 'shared')`,
    ).all(p.id);
    if (identities.length === 0) continue;

    const identIds = identities.map((i) => i.id);
    const placeholders = identIds.map(() => '?').join(',');

    const recentStats = db.prepare(
      `SELECT COUNT(*) AS recent_count, MAX(occurred_at) AS last_at
       FROM source_version
       WHERE sender_identity_id IN (${placeholders})
         AND retracted = 0
         AND occurred_at >= ?`,
    ).get(...identIds, cutoffIso);

    const totalStats = db.prepare(
      `SELECT COUNT(*) AS total_count, MAX(occurred_at) AS last_at
       FROM source_version
       WHERE sender_identity_id IN (${placeholders})
         AND retracted = 0`,
    ).get(...identIds);

    const identityMsgSum = identities.reduce((sum, i) => sum + (i.message_count || 0), 0);
    const recentMessageCount = recentStats?.recent_count || 0;
    const totalMessageCount = totalStats?.total_count || identityMsgSum;
    if ((totalStats?.total_count || 0) > 0 && recentMessageCount === 0) continue;
    const openWorkItems = db.prepare(
      `SELECT COUNT(*) AS c FROM work_item WHERE person_id = ? AND status IN ('published', 'pending_verification')`,
    ).get(p.id).c;

    contacts.push({
      personId: p.id,
      displayName: p.display_name,
      priority: p.priority,
      identityCount: identities.length,
      channels: [...new Set(identities.map((i) => i.channel))],
      recentMessageCount,
      totalMessageCount,
      openWorkItemCount: openWorkItems,
      lastSeenAt: recentStats?.last_at || totalStats?.last_at || identities.map((i) => i.last_seen_at).filter(Boolean).sort().pop() || null,
      identities: identities.map((i) => ({
        id: i.id,
        channel: i.channel,
        nativeId: i.native_id,
        displayName: i.display_name,
      })),
    });
  }

  contacts.sort((a, b) => {
    if (a.priority === 'high' && b.priority !== 'high') return -1;
    if (b.priority === 'high' && a.priority !== 'high') return 1;
    if (b.recentMessageCount !== a.recentMessageCount) return b.recentMessageCount - a.recentMessageCount;
    if (b.totalMessageCount !== a.totalMessageCount) return b.totalMessageCount - a.totalMessageCount;
    if (b.openWorkItemCount !== a.openWorkItemCount) return b.openWorkItemCount - a.openWorkItemCount;
    return String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || ''));
  });

  return contacts.slice(0, safeLimit);
}

/**
 * §5 Confirm or clear user's own account (is_self).
 */
export function setPersonSelf(store, personId, isSelf = true) {
  return store.setPersonSelf({ personId, isSelf });
}

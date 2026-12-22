export function safeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function $(id) {
  return document.getElementById(id);
}

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'value' && 'value' in node) {
      node.value = String(v);
      if (tag !== 'textarea' && tag !== 'select') node.setAttribute('value', String(v));
    }
    else if (k === 'dataset' && typeof v === 'object') {
      for (const [dk, dv] of Object.entries(v)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      }
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v === true) {
      node.setAttribute(k, '');
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

export function svgIcon(symbolId, width = 14, height = 14) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${symbolId}`);
  svg.appendChild(use);
  return svg;
}

export function createJianIllustration() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '14 7 44 49');
  svg.setAttribute('width', '64');
  svg.setAttribute('height', '64');
  svg.setAttribute('aria-hidden', 'true');

  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  g.setAttribute('fill', 'none');
  g.setAttribute('stroke', '#20201E');
  g.setAttribute('stroke-linecap', 'round');
  g.setAttribute('stroke-linejoin', 'round');

  const body = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  body.setAttribute('stroke-width', '.86');
  body.setAttribute(
    'd',
    'M47.7 13C46.7 13.7 46.3 15.1 46.2 16.9C46.3 27 46.3 39.4 46 45.1C45.7 49.7 42.2 53.1 35.9 53.2C29.6 53.3 25.2 49.8 24.3 44.5C23.4 39 23.8 24.2 24.1 17.8C24.4 12.7 27.9 9.6 32.5 9.4C37.2 9.2 40.4 12.2 40.6 17.5C40.8 27.1 40.7 37.7 40.5 44.1C40.3 48 38.2 50.2 35.1 50.2C32.1 50.3 29.6 48.1 29.4 45.2C28.9 36.3 28.9 24.8 29 20.4C29 18.9 28.7 18.1 28 17.8',
  );
  const smile = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  smile.setAttribute('stroke-width', '.56');
  smile.setAttribute('d', 'M33.7 29.8C34.7 30.4 36.3 30.4 37.2 29.7');
  g.append(body, smile);

  const eyeL = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  eyeL.setAttribute('fill', '#D65332');
  eyeL.setAttribute('d', 'M32.2 21C33 20.8 33.8 20.9 34.5 21.2C34.5 22.6 34.4 24.1 34.3 25.5C33.6 25.7 32.9 25.7 32.2 25.5C32.2 24 32.2 22.5 32.2 21Z');
  const eyeR = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  eyeR.setAttribute('fill', '#D65332');
  eyeR.setAttribute('d', 'M36.7 21C37.4 20.8 38.1 20.9 38.7 21.1C38.6 22.6 38.6 24.1 38.5 25.5C37.8 25.7 37.1 25.7 36.6 25.5C36.7 24 36.7 22.5 36.7 21Z');

  svg.append(g, eyeL, eyeR);
  return svg;
}

export function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

const LOCAL_TIME_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function formatLocalTime(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return LOCAL_TIME_FORMATTER.format(d);
}

const meetingFormatterCache = new Map();

export function formatMeetingRange(startsAt, endsAt, timeZone) {
  const key = String(timeZone || 'UTC');
  let fmt = meetingFormatterCache.get(key);
  if (!fmt) {
    if (meetingFormatterCache.size >= 32) meetingFormatterCache.clear();
    fmt = new Intl.DateTimeFormat('zh-CN', {
      timeZone: key,
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    meetingFormatterCache.set(key, fmt);
  }
  return fmt.formatRange(new Date(startsAt), new Date(endsAt));
}

export function initialsOf(name) {
  const raw = String(name || 'BD')
    .trim()
    .replace(/^(?:待处理|待跟进|待核实|需重算|已完成)\s*[·:：]\s*/u, '')
    .replace(/[()（）[\]【】<>《》「」『』,，、·:：/\\|｜]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return 'BD';
  const parts = raw.split(' ').filter(Boolean);
  if (/^[\u4e00-\u9fff]/.test(parts[0])) {
    return parts[0].slice(0, 2);
  }
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return raw.slice(0, 2).toUpperCase();
}

export function displayWorkItemTitle(title) {
  return String(title || '')
    .replace(/^(?:待处理|待跟进|待核实|需重算|已完成)\s*[·:：]\s*/u, '');
}

let toastTimer = null;
export function showToast(message, { error = false, duration = 3000 } = {}) {
  const banner = $('toast-banner');
  const msgNode = $('toast-message');
  if (!banner || !msgNode) return;
  clearTimeout(toastTimer);
  msgNode.textContent = message;
  banner.classList.toggle('is-error', Boolean(error));
  banner.hidden = false;
  toastTimer = setTimeout(() => {
    banner.hidden = true;
  }, duration);
}

export function buildHighlightedSourceParagraph(originalText, quotes, activeQuote = '') {
  const p = el('p', { class: 'watch-source-body' });
  if (!originalText) {
    p.textContent = originalText || '';
    return { node: p, matchedQuotes: 0 };
  }

  const intervals = [];
  for (const quote of [...new Set(quotes.filter(Boolean))]) {
    let from = 0;
    while (from < originalText.length) {
      const index = originalText.indexOf(quote, from);
      if (index === -1) break;
      intervals.push({ index, end: index + quote.length, quote });
      from = index + Math.max(quote.length, 1);
    }
  }
  intervals.sort((left, right) => left.index - right.index || right.end - left.end);

  const accepted = [];
  for (const interval of intervals) {
    if (accepted.some((existing) => interval.index < existing.end && interval.end > existing.index)) continue;
    accepted.push(interval);
  }

  if (accepted.length === 0) {
    p.textContent = originalText;
    return { node: p, matchedQuotes: 0 };
  }

  const frag = document.createDocumentFragment();
  let cursor = 0;
  for (const interval of accepted) {
    if (interval.index > cursor) {
      frag.appendChild(document.createTextNode(originalText.slice(cursor, interval.index)));
    }
    frag.appendChild(el('mark', {
      class: interval.quote === activeQuote ? 'active-quote' : 'source-quote',
      dataset: { sourceQuote: interval.quote },
      text: originalText.slice(interval.index, interval.end),
    }));
    cursor = interval.end;
  }
  if (cursor < originalText.length) frag.appendChild(document.createTextNode(originalText.slice(cursor)));
  p.appendChild(frag);
  return { node: p, matchedQuotes: accepted.length };
}

export function downloadCalendarIcs({ title, dtVal, tz }) {
  const start = new Date(dtVal);
  const pad = (n) => String(n).padStart(2, '0');
  const toIcsUtc = (d) =>
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00Z`;
  const end = new Date(start.getTime() + 30 * 60_000);
  const escapeIcsText = (value) =>
    String(value || '')
      .replace(/\\/g, '\\\\')
      .replace(/\r\n|\r|\n/g, '\\n')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,');
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//BriefDesk//Followup//CN',
    'BEGIN:VEVENT',
    `DTSTART:${toIcsUtc(start)}`,
    `DTEND:${toIcsUtc(end)}`,
    `SUMMARY:${escapeIcsText(title)}`,
    `DESCRIPTION:${escapeIcsText(`时区参考 ${tz}`)}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'briefdesk-followup.ics';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

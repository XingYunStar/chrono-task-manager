/**
 * A small, dependency-free 5-field cron implementation.
 * Fields: minute hour day-of-month month day-of-week.
 * The schedule is interpreted in the server's local timezone.
 */

export class CronError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CronError';
  }
}

const FIELD_SPECS = [
  { key: 'minute', label: '分钟', min: 0, max: 59 },
  { key: 'hour', label: '小时', min: 0, max: 23 },
  { key: 'dayOfMonth', label: '日期', min: 1, max: 31 },
  {
    key: 'month',
    label: '月份',
    min: 1,
    max: 12,
    names: { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 },
  },
  {
    key: 'dayOfWeek',
    label: '星期',
    min: 0,
    max: 7,
    names: { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 },
  },
];

const DOW_SHORT = ['日', '一', '二', '三', '四', '五', '六'];

function pad2(value) {
  return String(value).padStart(2, '0');
}

function isWildcard(raw) {
  return raw === '*' || raw === '?';
}

function parseValue(token, spec) {
  const normalized = String(token).trim().toLowerCase();
  if (!normalized) throw new CronError(`${spec.label}字段不能为空`);
  if (spec.names && Object.hasOwn(spec.names, normalized)) return spec.names[normalized];
  if (!/^\d+$/.test(normalized)) {
    throw new CronError(`“${token}”不是有效的${spec.label}值`);
  }
  const value = Number(normalized);
  if (value < spec.min || value > spec.max) {
    throw new CronError(`${spec.label}值 ${value} 超出范围（${spec.min}-${spec.max}）`);
  }
  return value;
}

function parseField(raw, spec) {
  const values = new Set();
  const tokens = raw.split(',');

  for (const token of tokens) {
    if (!token) throw new CronError(`${spec.label}字段存在空项`);
    const pieces = token.split('/');
    if (pieces.length > 2) throw new CronError(`“${token}”的步长写法不正确`);
    const base = pieces[0];
    const stepText = pieces[1];
    let step = 1;

    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) {
        throw new CronError(`步长“${stepText}”必须是大于 0 的整数`);
      }
      step = Number(stepText);
    }

    let start;
    let end;

    if (base === '*' || base === '?') {
      start = spec.min;
      end = spec.max;
    } else if (base.includes('-')) {
      const rangeParts = base.split('-');
      if (rangeParts.length !== 2) throw new CronError(`范围“${base}”写法不正确`);
      start = parseValue(rangeParts[0], spec);
      end = parseValue(rangeParts[1], spec);
      if (start > end) throw new CronError(`范围“${base}”的起始值不能大于结束值`);
    } else {
      start = parseValue(base, spec);
      end = stepText !== undefined ? spec.max : start;
    }

    if (start < spec.min || start > spec.max) {
      throw new CronError(`${spec.label}起始值 ${start} 超出范围（${spec.min}-${spec.max}）`);
    }

    for (let value = start; value <= end; value += step) {
      const normalized = spec.key === 'dayOfWeek' && value === 7 ? 0 : value;
      values.add(normalized);
    }
  }

  if (values.size === 0) throw new CronError(`${spec.label}字段没有可用取值`);
  return values;
}

/**
 * Parse and validate a 5-field cron expression.
 */
export function parseCron(expression) {
  if (typeof expression !== 'string') throw new CronError('Cron 表达式必须是文本');
  const normalized = expression.trim().replace(/\s+/g, ' ');
  if (!normalized) throw new CronError('请输入 Cron 表达式');

  const fields = normalized.split(' ');
  if (fields.length !== 5) {
    throw new CronError('Cron 表达式需要 5 个字段：分 时 日 月 周');
  }

  // "?" is accepted as a wildcard for the two day fields.
  if (fields[2] === '?') fields[2] = '*';
  if (fields[4] === '?') fields[4] = '*';
  if (fields.some((field) => field.includes('?'))) {
    throw new CronError('“?”只能用于日期或星期字段');
  }

  const values = fields.map((field, index) => parseField(field, FIELD_SPECS[index]));
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = values;

  return {
    expression: normalized,
    rawFields: fields,
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domRestricted: !isWildcard(fields[2]),
    dowRestricted: !isWildcard(fields[4]),
  };
}

function dayMatches(parsed, date) {
  const domMatch = parsed.daysOfMonth.has(date.getDate());
  const dowMatch = parsed.daysOfWeek.has(date.getDay());

  if (!parsed.domRestricted && !parsed.dowRestricted) return true;
  if (parsed.domRestricted && parsed.dowRestricted) return domMatch || dowMatch;
  return parsed.domRestricted ? domMatch : dowMatch;
}

/**
 * Return the first occurrence strictly after `from`, or null if there is none
 * within five years. Matching is done against local clock fields.
 */
export function nextCronDate(expressionOrParsed, from = new Date()) {
  const parsed = typeof expressionOrParsed === 'string'
    ? parseCron(expressionOrParsed)
    : expressionOrParsed;

  if (!(from instanceof Date) || Number.isNaN(from.getTime())) {
    throw new CronError('起始时间无效');
  }

  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const limit = new Date(from.getTime());
  limit.setFullYear(limit.getFullYear() + 5);

  while (cursor <= limit) {
    if (!parsed.months.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    if (!dayMatches(parsed, cursor)) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    if (!parsed.hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }

    if (!parsed.minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }

    return cursor;
  }

  return null;
}

function sorted(set) {
  return [...set].sort((a, b) => a - b);
}

/**
 * Produce a short Chinese description for common cron shapes. The raw
 * expression is always shown alongside this description in the UI, so
 * uncommon shapes safely fall back to a generic label.
 */
export function describeCron(expressionOrParsed) {
  const parsed = typeof expressionOrParsed === 'string'
    ? parseCron(expressionOrParsed)
    : expressionOrParsed;
  const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = parsed.rawFields;
  const domStar = isWildcard(domRaw);
  const monthStar = isWildcard(monthRaw);
  const dowStar = isWildcard(dowRaw);

  if (minuteRaw === '*' && hourRaw === '*' && domStar && monthStar && dowStar) {
    return '每分钟';
  }

  if (/^\*\/\d+$/.test(minuteRaw) && hourRaw === '*' && domStar && monthStar && dowStar) {
    const step = Number(minuteRaw.slice(2));
    return step === 1 ? '每分钟' : `每 ${step} 分钟`;
  }

  if (/^\*\/\d+$/.test(hourRaw) && /^\d+$/.test(minuteRaw) && domStar && monthStar && dowStar) {
    const step = Number(hourRaw.slice(2));
    const minute = Number(minuteRaw);
    return `每 ${step} 小时${minute === 0 ? '整点' : `的第 ${minute} 分钟`}`;
  }

  if (hourRaw === '*' && domStar && monthStar && dowStar) {
    if (minuteRaw === '0') return '每小时整点';
    if (/^\d+$/.test(minuteRaw)) return `每小时的第 ${Number(minuteRaw)} 分钟`;
    if (/^\d+(,\d+)+$/.test(minuteRaw)) {
      return `每小时的第 ${minuteRaw.split(',').map(Number).join('、')} 分钟`;
    }
    return '自定义 Cron 计划';
  }

  if (/^\d+$/.test(minuteRaw) && hourRaw === '*' && domStar && monthStar && dowStar) {
    return minuteRaw === '0' ? '每小时整点' : `每小时的第 ${Number(minuteRaw)} 分钟`;
  }

  if (/^\d+$/.test(minuteRaw) && /^\d+$/.test(hourRaw)) {
    const time = `${pad2(Number(hourRaw))}:${pad2(Number(minuteRaw))}`;

    if (monthStar && domStar && dowStar) return `每天 ${time}`;

    if (monthStar && !domStar && dowStar) {
      if (domRaw.includes('*')) return '自定义 Cron 计划';
      const days = sorted(parsed.daysOfMonth);
      return `每月 ${days.join('、')} 日 ${time}`;
    }

    if (monthStar && domStar && !dowStar) {
      if (dowRaw.includes('*')) return '自定义 Cron 计划';
      const days = sorted(parsed.daysOfWeek);
      if (days.length === 5 && days.every((day, index) => day === index + 1)) {
        return `工作日 ${time}`;
      }
      if (days.length === 1) return `每周${DOW_SHORT[days[0]]} ${time}`;
      return `每周${days.map((day) => DOW_SHORT[day]).join('、')} ${time}`;
    }

    if (!monthStar && domStar && dowStar) {
      if (monthRaw.includes('*')) return '自定义 Cron 计划';
      const months = sorted(parsed.months);
      if (months.length === 1) return `每年 ${months[0]} 月每天 ${time}`;
      return `每年 ${months.join('、')} 月每天 ${time}`;
    }

    if (!monthStar && !domStar && dowStar) {
      if (monthRaw.includes('*') || domRaw.includes('*')) return '自定义 Cron 计划';
      const months = sorted(parsed.months);
      const days = sorted(parsed.daysOfMonth);
      if (months.length === 1 && days.length === 1) {
        return `每年 ${months[0]} 月 ${days[0]} 日 ${time}`;
      }
    }
  }

  if (
    /^\d+(,\d+)*$/.test(minuteRaw) &&
    /^\d+(,\d+)*$/.test(hourRaw) &&
    domStar &&
    monthStar &&
    dowStar
  ) {
    const times = [];
    for (const hour of sorted(parsed.hours)) {
      for (const minute of sorted(parsed.minutes)) {
        times.push(`${pad2(hour)}:${pad2(minute)}`);
      }
    }
    return `每天 ${times.join('、')}`;
  }

  return '自定义 Cron 计划';
}

/**
 * Validate an expression and return its next occurrences.
 */
export function validateCron(expression, { from = new Date(), count = 3 } = {}) {
  try {
    const parsed = parseCron(expression);
    const nextRuns = [];
    let cursor = from;

    for (let index = 0; index < count; index += 1) {
      const next = nextCronDate(parsed, cursor);
      if (!next) break;
      nextRuns.push(next.toISOString());
      cursor = next;
    }

    if (nextRuns.length === 0) {
      return { valid: false, error: '该表达式在未来五年内不会触发' };
    }

    return {
      valid: true,
      description: describeCron(parsed),
      nextRuns,
    };
  } catch (error) {
    return { valid: false, error: error instanceof Error ? error.message : 'Cron 表达式无效' };
  }
}

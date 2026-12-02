import { dayOfWeek, isValidDate } from './dates.js';

// deduct: 연차 사용 일수로 집계하는지 여부. false 인 종류는 '기타 휴가'로 따로 집계합니다.
// short: 달력 칸에 표시할 짧은 이름
export const LEAVE_TYPES = {
  annual:  { label: '연차',      short: '연차', deduct: true,  half: false },
  am_half: { label: '오전 반차', short: '오전', deduct: true,  half: true },
  pm_half: { label: '오후 반차', short: '오후', deduct: true,  half: true },
  sick:    { label: '병가',      short: '병가', deduct: false, half: false },
  family:  { label: '경조사',    short: '경조', deduct: false, half: false },
  other:   { label: '기타',      short: '기타', deduct: false, half: false },
};

export const DEDUCT_TYPES = Object.keys(LEAVE_TYPES).filter((t) => LEAVE_TYPES[t].deduct);
export const MAX_DATES_PER_ENTRY = 31;

export function typeLabel(type) {
  return LEAVE_TYPES[type]?.label ?? type;
}

export function isWeekend(date) {
  const dow = dayOfWeek(date);
  return dow === 0 || dow === 6;
}

/**
 * 직원이 고른 날짜들을 검증하고 저장할 기록을 만듭니다. 휴가는 하루 단위로만 입력합니다.
 * 주말은 고를 수 없고, 공휴일은 직원이 고르지 않으므로 따로 빼지 않습니다.
 * 반환: { error } 또는 { days: [{ date, days }] } (날짜순)
 */
export function planDays({ type, dates }) {
  const def = LEAVE_TYPES[type];
  if (!def) return { error: '휴가 종류를 선택해 주세요.' };
  const list = [...new Set((dates ?? []).map((d) => String(d).trim()).filter(Boolean))].sort();
  if (list.length === 0) return { error: '달력에서 휴가 날짜를 골라 주세요.' };
  if (list.length > MAX_DATES_PER_ENTRY) return { error: `한 번에 ${MAX_DATES_PER_ENTRY}일까지만 등록할 수 있어요.` };
  for (const d of list) {
    if (!isValidDate(d)) return { error: '날짜를 다시 골라 주세요.' };
    if (isWeekend(d)) return { error: '주말은 휴가로 등록할 수 없어요.' };
  }
  return { days: list.map((date) => ({ date, days: def.half ? 0.5 : 1 })) };
}

// 같은 날 기존 기록과 겹치는지 확인합니다. 같은 날 오전 반차와 오후 반차는 함께 쓸 수 있습니다.
export function findConflict(type, date, existing) {
  for (const r of existing) {
    if (r.end_date < date || r.start_date > date) continue;
    const bothHalf = LEAVE_TYPES[type]?.half && LEAVE_TYPES[r.type]?.half;
    if (bothHalf && r.type !== type && r.start_date === r.end_date) continue;
    return r;
  }
  return null;
}

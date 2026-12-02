import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planDays, findConflict, isWeekend } from '../src/lib/leave.js';
import { currentYm, todayKST, addMonths, lastDayOfMonth, isValidDate, formatDatesShort, formatRangeShort } from '../src/lib/dates.js';

test('고른 날짜마다 하루, 반차는 0.5일', () => {
  assert.deepEqual(planDays({ type: 'annual', dates: ['2026-12-03', '2026-12-01', '2026-12-02'] }).days, [
    { date: '2026-12-01', days: 1 },
    { date: '2026-12-02', days: 1 },
    { date: '2026-12-03', days: 1 },
  ]);
  assert.deepEqual(planDays({ type: 'pm_half', dates: ['2026-12-04'] }).days, [{ date: '2026-12-04', days: 0.5 }]);
});

test('같은 날짜를 두 번 골라도 하루로 센다', () => {
  assert.equal(planDays({ type: 'annual', dates: ['2026-12-01', '2026-12-01'] }).days.length, 1);
});

test('공휴일은 따로 빼지 않는다 (직원이 고른 날만 센다)', () => {
  // 2026-12-25 성탄절(금)을 골랐다면 그대로 하루
  assert.equal(planDays({ type: 'annual', dates: ['2026-12-24', '2026-12-25'] }).days.length, 2);
});

test('주말, 빈 선택, 잘못된 입력은 거부', () => {
  assert.ok(isWeekend('2026-12-05') && isWeekend('2026-12-06') && !isWeekend('2026-12-07'));
  assert.ok(planDays({ type: 'annual', dates: ['2026-12-05'] }).error);
  assert.ok(planDays({ type: 'annual', dates: [] }).error);
  assert.ok(planDays({ type: 'nope', dates: ['2026-12-01'] }).error);
  assert.ok(planDays({ type: 'annual', dates: ['2026-02-30'] }).error);
  const many = Array.from({ length: 40 }, (_, i) => `2027-0${1 + Math.floor(i / 20)}-${String((i % 20) + 1).padStart(2, '0')}`);
  assert.ok(planDays({ type: 'annual', dates: many }).error);
});

test('겹치는 기록 판정: 같은 날 오전·오후 반차만 허용', () => {
  const am = [{ type: 'am_half', start_date: '2026-11-27', end_date: '2026-11-27' }];
  assert.equal(findConflict('pm_half', '2026-11-27', am), null);
  assert.ok(findConflict('am_half', '2026-11-27', am));
  assert.ok(findConflict('annual', '2026-11-27', am));
  assert.equal(findConflict('annual', '2026-11-30', am), null);
  // 예전 기간 기록과도 겹침을 판정한다
  const range = [{ type: 'annual', start_date: '2026-11-23', end_date: '2026-11-25' }];
  assert.ok(findConflict('pm_half', '2026-11-24', range));
});

test('날짜 표시', () => {
  assert.equal(formatDatesShort(['2026-11-24', '2026-11-23', '2026-11-27']), '11/23·24·27');
  assert.equal(formatDatesShort(['2026-11-30', '2026-12-01']), '11/30·12/1');
  assert.equal(formatRangeShort('2026-11-23', '2026-11-24'), '11/23~24');
});

test('날짜 도우미', () => {
  assert.equal(addMonths('2026-12', 1), '2027-01');
  assert.equal(addMonths('2026-01', -1), '2025-12');
  assert.equal(lastDayOfMonth('2028-02'), '2028-02-29');
  assert.equal(isValidDate('2026-13-01'), false);
  assert.equal(todayKST(new Date('2026-11-30T15:30:00Z')), '2026-12-01');
  assert.equal(currentYm(new Date('2026-11-30T15:30:00Z')), '2026-12');
});

'use client';

import { useState } from 'react';
import { LEAVE_TYPES } from '@/lib/leave';

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

function monthCells(ym) {
  const [y, m] = ym.split('-').map(Number);
  const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const cells = Array(firstDow).fill(null);
  for (let d = 1; d <= lastDay; d += 1) cells.push(`${ym}-${String(d).padStart(2, '0')}`);
  return cells;
}

// 그날 이미 등록된 기록으로 더 등록할 수 없는지 판단합니다. 오전·오후 반차는 하나씩만 있으면 나머지 반차를 더할 수 있습니다.
function isFull(types = []) {
  if (types.some((t) => !LEAVE_TYPES[t]?.half)) return true;
  return types.includes('am_half') && types.includes('pm_half');
}

function markText(types = []) {
  if (types.length === 0) return '';
  if (types.length > 1) return '반차2';
  return LEAVE_TYPES[types[0]]?.short ?? '';
}

/**
 * 휴가 등록 폼. 달력에서 날짜를 여러 개 골라 하루 단위로 등록합니다.
 * marks: { 'YYYY-MM-DD': ['annual', ...] } 이미 등록된 기록 (직원 본인)
 * employees + marksByEmployee: 관리자 대리 등록용. 고른 직원의 기록을 달력에 표시합니다.
 */
export default function LeaveForm({ action, ym, today, marks = {}, employees = null, marksByEmployee = {} }) {
  const [type, setType] = useState('annual');
  const [employeeId, setEmployeeId] = useState('');
  const [selected, setSelected] = useState([]);
  const half = LEAVE_TYPES[type]?.half;
  const current = employees ? marksByEmployee[employeeId] ?? {} : marks;
  const total = selected.length * (half ? 0.5 : 1);
  const needEmployee = employees && !employeeId;

  const toggle = (d) => setSelected((s) => (s.includes(d) ? s.filter((x) => x !== d) : [...s, d].sort()));

  return (
    <form action={action} className="leave-form">
      <input type="hidden" name="ym" value={ym} />
      {selected.map((d) => <input key={d} type="hidden" name="dates" value={d} />)}

      {employees && (
        <div>
          <label htmlFor="employeeId">직원</label>
          <select
            id="employeeId" name="employeeId" required value={employeeId}
            onChange={(e) => { setEmployeeId(e.target.value); setSelected([]); }}
          >
            <option value="" disabled>직원 선택</option>
            {employees.map((e) => (
              <option key={e.id} value={e.id}>{e.department ? `${e.name} · ${e.department}` : e.name}</option>
            ))}
          </select>
        </div>
      )}

      <div>
        <label htmlFor="type">종류</label>
        <select id="type" name="type" value={type} onChange={(e) => setType(e.target.value)}>
          {Object.entries(LEAVE_TYPES).map(([k, v]) => (
            <option key={k} value={k}>{v.label}{v.half ? ' (0.5일)' : ''}{v.deduct ? '' : ' (연차 미차감)'}</option>
          ))}
        </select>
      </div>

      <div>
        <div className="spread" style={{ marginBottom: 6 }}>
          <span className="small muted" style={{ fontWeight: 500 }}>날짜 (여러 개 선택 가능)</span>
          {selected.length > 0 && (
            <button type="button" className="ghost small" onClick={() => setSelected([])}>선택 해제</button>
          )}
        </div>
        <div className="cal" role="group" aria-label="휴가 날짜 선택">
          {WEEKDAYS.map((w, i) => <span key={w} className={`wd ${i === 0 ? 'sun' : ''}`}>{w}</span>)}
          {monthCells(ym).map((d, i) => {
            if (!d) return <span key={`b${i}`} />;
            const dow = i % 7;
            const weekend = dow === 0 || dow === 6;
            const types = current[d] ?? [];
            const full = isFull(types);
            const on = selected.includes(d);
            const cls = ['day', weekend && 'weekend', d === today && 'today', on && 'sel', types.length && 'taken'].filter(Boolean).join(' ');
            return (
              <button
                key={d} type="button" className={cls} data-date={d}
                disabled={weekend || full || needEmployee}
                aria-pressed={on}
                aria-label={`${Number(d.slice(5, 7))}월 ${Number(d.slice(8))}일${types.length ? ` (${types.map((t) => LEAVE_TYPES[t]?.label).join(', ')} 등록됨)` : ''}`}
                onClick={() => toggle(d)}
              >
                <span>{Number(d.slice(8))}</span>
                <span className="mk">{markText(types)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div>
        <label htmlFor="memo">메모 (선택)</label>
        <input id="memo" name="memo" maxLength={200} placeholder="예: 가족 여행" />
      </div>

      <div>
        <button type="submit" className="block" disabled={selected.length === 0}>
          {selected.length === 0
            ? (needEmployee ? '직원을 먼저 고르세요' : '날짜를 고르세요')
            : `${selected.length}일 선택 · ${LEAVE_TYPES[type].label} ${total}일 등록`}
        </button>
        <p className="small muted" style={{ margin: '6px 0 0' }}>
          쉬는 날을 하루씩 눌러 고르세요. 주말은 고를 수 없고, 반차는 0.5일로 계산됩니다.
        </p>
      </div>
    </form>
  );
}

import { query, one, transaction } from './db.js';
import { DEDUCT_TYPES, LEAVE_TYPES, planDays, findConflict, typeLabel } from './leave.js';
import { addDays, formatDateKo, formatDatesShort, monthRange, formatYmKo, todayKST } from './dates.js';

/**
 * 직원별 사용 집계. year 의 누적 사용, ym 의 월간 사용, 월말 확인 여부를 돌려줍니다.
 * planned_year 는 올해 누적 중 오늘 이후로 등록된(예정) 연차 일수입니다.
 * month_count, year_count 는 휴가 등록 건수입니다. 날짜를 여러 개 골라 한 번에 등록하면 하루마다 기록이
 * 생기지만, 같은 트랜잭션에서 저장돼 created_at 이 같으므로 created_at 으로 묶어 1건으로 셉니다.
 * employeeId 를 주면 그 직원 한 명만, 아니면 재직 중인 전 직원.
 */
export async function getSummaries({ year, ym, employeeId = null }) {
  return query(
    `select e.id, e.name, e.department, e.phone, e.last_entry_at, e.last_entry_by,
            count(distinct r.created_at)::int as year_count,
            count(distinct r.created_at) filter (where to_char(r.start_date, 'YYYY-MM') = $2)::int as month_count,
            coalesce(sum(r.days) filter (where r.type = any($3)), 0) as used_year,
            coalesce(sum(r.days) filter (where r.type = any($3) and r.start_date > $5::date), 0) as planned_year,
            coalesce(sum(r.days) filter (where r.type <> all($3)), 0) as other_year,
            coalesce(sum(r.days) filter (where r.type = any($3) and to_char(r.start_date, 'YYYY-MM') = $2), 0) as used_month,
            coalesce(sum(r.days) filter (where r.type <> all($3) and to_char(r.start_date, 'YYYY-MM') = $2), 0) as other_month,
            c.confirmed_at
       from employees e
       left join leave_records r on r.employee_id = e.id
             and r.start_date >= make_date($1, 1, 1) and r.start_date <= make_date($1, 12, 31)
       left join monthly_confirmations c on c.employee_id = e.id and c.ym = $2
      where e.active and ($4::int is null or e.id = $4)
      group by e.id, c.confirmed_at
      order by e.department, e.name`,
    [year, ym, DEDUCT_TYPES, employeeId, todayKST()],
  );
}

// 기록 목록을 직원별 "11/23·24 연차 2일, 11/27 오전 반차" 형태 문장으로 묶습니다.
// 한 번에 등록한 같은 종류의 날짜들을 한 덩어리로 보여줍니다.
export function describeByEmployee(records) {
  const groups = new Map();
  for (const r of records) {
    const key = `${r.employee_id}|${new Date(r.created_at).getTime()}|${r.type}`;
    if (!groups.has(key)) groups.set(key, { employee_id: r.employee_id, type: r.type, dates: [], days: 0, first: r.start_date });
    const g = groups.get(key);
    g.dates.push(r.start_date);
    g.days += r.days;
    if (r.start_date < g.first) g.first = r.start_date;
  }
  const byEmp = new Map();
  for (const g of [...groups.values()].sort((a, b) => a.first.localeCompare(b.first))) {
    if (!byEmp.has(g.employee_id)) byEmp.set(g.employee_id, []);
    const showDays = !LEAVE_TYPES[g.type]?.half && g.days !== 1;
    byEmp.get(g.employee_id).push(`${formatDatesShort(g.dates)} ${typeLabel(g.type)}${showDays ? ` ${fmt(g.days)}일` : ''}`);
  }
  return new Map([...byEmp].map(([k, v]) => [k, v.join(', ')]));
}

function fmt(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

export async function getRecords({ employeeId = null, start, end }) {
  return query(
    `select r.*, e.name, e.department
       from leave_records r join employees e on e.id = r.employee_id
      where r.start_date between $1 and $2 and ($3::int is null or r.employee_id = $3)
      order by r.start_date, e.department, e.name, r.id`,
    [start, end, employeeId],
  );
}

// 휴가 기록을 추가하거나 지울 때 직원의 최근 입력 시각을 갱신합니다.
async function touchEmployee(q, employeeId, asAdmin) {
  await q('update employees set last_entry_at = now(), last_entry_by = $2 where id = $1', [employeeId, asAdmin ? 'admin' : 'self']);
}

export async function isConfirmed(employeeId, ym) {
  return Boolean(await one('select 1 from monthly_confirmations where employee_id = $1 and ym = $2', [employeeId, ym]));
}

/**
 * 고른 날짜들을 하루 단위 기록으로 등록합니다.
 * asAdmin 이면 월말 확인으로 잠긴 달에도 등록할 수 있습니다.
 */
export async function addLeave({ employeeId, type, dates, memo = '', asAdmin = false }) {
  return transaction(async (tx) => {
    // 같은 직원의 동시 등록으로 중복이 생기지 않게 직원 행을 잠급니다.
    const emp = await tx.query('select id from employees where id = $1 and active for update', [employeeId]);
    if (emp.length === 0) return { error: '직원 정보를 찾을 수 없습니다.' };

    const plan = planDays({ type, dates });
    if (plan.error) return plan;
    const list = plan.days.map((d) => d.date);

    if (!asAdmin) {
      const months = [...new Set(list.map((d) => d.slice(0, 7)))];
      const locked = await tx.query(
        'select ym from monthly_confirmations where employee_id = $1 and ym = any($2)',
        [employeeId, months],
      );
      if (locked.length > 0) {
        return { error: `${formatYmKo(locked[0].ym.trim())}은 이미 입력 완료한 달이라 수정할 수 없어요. 관리자에게 확인 취소를 요청해 주세요.` };
      }
    }

    const existing = await tx.query(
      'select type, start_date, end_date from leave_records where employee_id = $1 and start_date <= $3 and end_date >= $2',
      [employeeId, list[0], list[list.length - 1]],
    );
    for (const d of list) {
      const c = findConflict(type, d, existing);
      if (c) return { error: `${formatDateKo(d)}에 이미 ${typeLabel(c.type)} 기록이 있어요.` };
    }

    const cleanMemo = String(memo ?? '').trim().slice(0, 200);
    for (const d of plan.days) {
      await tx.query(
        `insert into leave_records (employee_id, type, start_date, end_date, days, memo, created_by)
         values ($1, $2, $3, $3, $4, $5, $6)`,
        [employeeId, type, d.date, d.days, cleanMemo, asAdmin ? 'admin' : 'self'],
      );
    }
    await touchEmployee(tx.query, employeeId, asAdmin);
    const days = plan.days.reduce((s, d) => s + d.days, 0);
    return { ok: true, days, count: plan.days.length, ym: list[0].slice(0, 7) };
  });
}

export async function deleteLeave({ recordId, employeeId = null, asAdmin = false }) {
  const rec = await one('select * from leave_records where id = $1', [recordId]);
  if (!rec || (!asAdmin && rec.employee_id !== employeeId)) return { error: '기록을 찾을 수 없습니다.' };
  if (!asAdmin && (await isConfirmed(rec.employee_id, rec.start_date.slice(0, 7)))) {
    return { error: '이미 입력 완료한 달의 기록은 삭제할 수 없어요. 관리자에게 확인 취소를 요청해 주세요.' };
  }
  await transaction(async (tx) => {
    await tx.query('delete from leave_records where id = $1', [recordId]);
    await touchEmployee(tx.query, rec.employee_id, asAdmin);
  });
  return { ok: true, ym: rec.start_date.slice(0, 7) };
}

export async function confirmMonth(employeeId, ym) {
  await query(
    'insert into monthly_confirmations (employee_id, ym) values ($1, $2) on conflict do nothing',
    [employeeId, ym],
  );
}

export async function unconfirmMonth(employeeId, ym) {
  await query('delete from monthly_confirmations where employee_id = $1 and ym = $2', [employeeId, ym]);
}

// 연간 표: 직원 × 1~12월 연차(반차 포함) 사용일수
export async function getYearMatrix(year) {
  const rows = await query(
    `select e.id, e.name, e.department,
            extract(month from r.start_date)::int as month,
            coalesce(sum(r.days) filter (where r.type = any($2)), 0) as used,
            coalesce(sum(r.days) filter (where r.type <> all($2)), 0) as other
       from employees e
       left join leave_records r on r.employee_id = e.id
             and r.start_date >= make_date($1, 1, 1) and r.start_date <= make_date($1, 12, 31)
      where e.active
      group by e.id, month
      order by e.department, e.name`,
    [year, DEDUCT_TYPES],
  );
  const byId = new Map();
  for (const r of rows) {
    if (!byId.has(r.id)) {
      byId.set(r.id, { id: r.id, name: r.name, department: r.department, months: Array(12).fill(0), used: 0, other: 0 });
    }
    const row = byId.get(r.id);
    if (r.month) {
      row.months[r.month - 1] = r.used;
      row.used += r.used;
      row.other += r.other;
    }
  }
  return [...byId.values()];
}

// 기록 목록을 달력 표시용 { 날짜: [종류...] } 로 바꿉니다. (예전 기간 기록도 날짜별로 펼칩니다)
export function marksOf(records) {
  const marks = {};
  for (const r of records) {
    for (let d = r.start_date; d <= r.end_date; d = addDays(d, 1)) (marks[d] ??= []).push(r.type);
  }
  return marks;
}

export { monthRange };

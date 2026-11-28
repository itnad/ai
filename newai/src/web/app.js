// newai 대시보드. 빌드 없이 브라우저가 바로 실행한다.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const STATUS = { queued: '대기', running: '실행 중', waiting_decision: '결정 대기', suspended: '이어가기 대기', done: '완료', needs_human: '사람 확인 필요', failed: '실패', cancelled: '취소' };
const BY = { human: '사람', auto: '자동', preselect: '골라 둔 답', policy: '정책' };

const state = { decisions: [], cur: 0, sel: 0, offset: 0, settings: null, jobs: [], detail: null, view: 'jobs' };

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const sv = res.headers.get('x-newai-server-version');
  const cv = res.headers.get('x-newai-code-version');
  const banner = $('#banner');
  if (sv && cv && sv !== cv) { banner.hidden = false; banner.textContent = `서버가 옛 코드(${sv})로 돌고 있습니다. 실행 중인 작업이 끝나면 새 코드(${cv})로 스스로 다시 시작합니다.`; }
  else banner.hidden = true;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `요청 실패(${res.status})`);
  return data;
}

function toast(msg) { console.log(msg); }

// ───── 결정 카드(하단) ─────
function curCard() { return state.decisions[state.cur] ?? null; }

function renderDock() {
  const c = curCard();
  $('#dock-empty').hidden = !!c;
  $('#dock-card').hidden = !c;
  if (!c) return;
  if (state.sel >= c.candidates.length) state.sel = 0;
  $('#dock-badge').textContent = c.level === 'human' ? '사람 승인' : (c.header || '결정');
  $('#dock-badge').className = `badge ${c.level === 'human' ? 'human' : ''}`;
  $('#dock-question').textContent = c.question;
  $('#dock-count').textContent = state.decisions.length > 1 ? `(${state.cur + 1}/${state.decisions.length})` : '';
  $('#dock-cands').innerHTML = c.candidates.map((x, i) => `
    <li class="cand ${i === state.sel ? 'sel' : ''} ${c.preselected === i ? 'pre' : ''}" data-index="${i}" data-testid="cand-${i}">
      <span class="no">${i + 1}.</span><span class="score">${x.score}점</span>
      <span class="label">${esc(x.label)}</span>
      ${x.autoSelectable ? '' : '<span class="tag">자동 선택 안 함</span>'}
      <span class="reason">${esc(x.reason)}</span>
    </li>`).join('');
  renderTimer();
}

function renderTimer() {
  const c = curCard();
  if (!c) return;
  const t = $('#dock-timer');
  if (c.status === 'paused') { t.textContent = '타이머 멈춤'; return; }
  if (c.deadlineAt == null) { t.textContent = c.level === 'human' ? '사람이 골라야 진행' : '자동 선택할 안이 없어 사람을 기다림'; return; }
  const left = Math.max(0, Math.round((c.deadlineAt - (Date.now() + state.offset)) / 1000));
  t.textContent = `${left}초 뒤 ${c.preselected != null ? '골라 둔 답' : '1순위'} 적용`;
}
setInterval(renderTimer, 500);

function upsertDecision(card) {
  const i = state.decisions.findIndex((d) => d.id === card.id);
  const open = card.status === 'pending' || card.status === 'paused';
  if (i >= 0 && !open) state.decisions.splice(i, 1);
  else if (i >= 0) state.decisions[i] = card;
  else if (open) state.decisions.push(card);
  if (state.cur >= state.decisions.length) { state.cur = Math.max(0, state.decisions.length - 1); state.sel = 0; }
  renderDock();
}

async function act(kind, payload) {
  const c = curCard();
  if (!c) return;
  try {
    const card = await api('POST', `/api/decisions/${c.id}/${kind}`, payload);
    if (card) upsertDecision(card);
  } catch (e) { alert(e.message); }
}

function openInput() {
  $('#dock-input-row').hidden = false;
  const inp = $('#dock-input');
  inp.value = '';
  inp.focus();
}

$('#dock-input').addEventListener('keydown', async (e) => {
  if (e.key === 'Escape') { $('#dock-input-row').hidden = true; e.target.blur(); }
  if (e.key === 'Enter' && e.target.value.trim()) {
    const text = e.target.value.trim();
    $('#dock-input-row').hidden = true;
    e.target.blur();
    await act('answer', { text });
  }
});

// 클릭은 선택 표시만 바꾼다(목록을 다시 그리면 두 번째 클릭이 새 요소에 떨어져 더블 클릭이 되지 않는다).
$('#dock-cands').addEventListener('click', (e) => {
  const li = e.target.closest('li.cand');
  if (!li) return;
  state.sel = Number(li.dataset.index);
  document.querySelectorAll('#dock-cands li.cand').forEach((x) => x.classList.toggle('sel', x === li));
});
$('#dock-cands').addEventListener('dblclick', (e) => {
  const li = e.target.closest('li.cand');
  if (li) act('answer', { choice: Number(li.dataset.index) });
});

document.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  const c = curCard();
  if (!c) return;
  const n = c.candidates.length;
  const k = e.key;
  let handled = true;
  if (k === 'ArrowDown' || k === 'j') state.sel = (state.sel + 1) % n;
  else if (k === 'ArrowUp' || k === 'k') state.sel = (state.sel - 1 + n) % n;
  else if (/^[1-9]$/.test(k) && Number(k) <= n) act('answer', { choice: Number(k) - 1 });
  else if (k === 'Enter') act('answer', { choice: state.sel });
  else if (k === 'p') act('preselect', { choice: c.preselected === state.sel ? null : state.sel });
  else if (k === 'i') openInput();
  else if (k === ' ') act(c.status === 'paused' ? 'resume' : 'pause');
  else if (k === ']') { state.cur = (state.cur + 1) % state.decisions.length; state.sel = 0; }
  else if (k === '[') { state.cur = (state.cur - 1 + state.decisions.length) % state.decisions.length; state.sel = 0; }
  else handled = false;
  if (handled) { e.preventDefault(); renderDock(); }
});

// ───── 대기 시간 ─────
function renderSettings() {
  const s = state.settings;
  if (!s) return;
  const sel = $('#timeout-select');
  const label = { '20s': '20초', '1m': '1분', '5m': '5분', '10m': '10분', '20m': '20분' };
  sel.innerHTML = s.timeouts.map((t) => `<option value="${t}" ${t === s.timeout ? 'selected' : ''}>${label[t] ?? t}</option>`).join('');
}
$('#timeout-select').addEventListener('change', async (e) => {
  try { state.settings = await api('PUT', '/api/settings/timeout', { value: e.target.value }); renderSettings(); }
  catch (err) { alert(err.message); }
});

// ───── 화면들 ─────
const views = {
  async jobs() {
    const [jobs, projects] = await Promise.all([api('GET', '/api/jobs?limit=100'), api('GET', '/api/projects')]);
    state.jobs = jobs;
    const v = $('#view');
    v.innerHTML = `
      <div class="panel">
        <h2>새 요청</h2>
        <div class="row" style="margin-bottom:8px">
          <input id="new-job-project" type="text" list="project-list" placeholder="프로젝트 이름" value="${esc(projects.at(-1)?.name ?? '')}">
          <datalist id="project-list">${projects.map((p) => `<option value="${esc(p.name)}">`).join('')}</datalist>
          <label class="muted"><input id="new-job-pipeline" type="checkbox"> 파이프라인(/p)</label>
        </div>
        <textarea id="new-job-text" placeholder="무엇을 만들까요? 작업 중이면 다음 요청으로 예약됩니다."></textarea>
        <div class="row" style="margin-top:8px"><button id="new-job-submit">요청 등록</button><span id="new-job-msg" class="muted"></span></div>
      </div>
      <div class="panel">
        <h2>작업 기록</h2>
        ${jobs.length ? `<table id="jobs-table"><thead><tr><th>상태</th><th>요청</th><th>프로젝트</th><th>비용</th><th>등록</th></tr></thead><tbody>
          ${jobs.map((j) => `<tr class="click" data-job="${j.id}"><td><span class="st ${j.status}">${STATUS[j.status] ?? j.status}</span></td><td>${esc(j.request.slice(0, 90))}</td><td>${esc(j.project_name ?? '')}</td><td class="mono">$${Number(j.cost_usd).toFixed(3)}</td><td class="muted">${new Date(j.created_at).toLocaleString('ko-KR')}</td></tr>`).join('')}
        </tbody></table>` : '<div class="empty">아직 작업이 없습니다.</div>'}
      </div>
      <div id="job-detail"></div>`;
    $('#new-job-submit').addEventListener('click', async () => {
      const text = $('#new-job-text').value.trim();
      if (!text) return;
      try {
        const job = await api('POST', '/api/jobs', { text, project: $('#new-job-project').value.trim(), kind: $('#new-job-pipeline').checked ? 'pipeline' : 'chat' });
        $('#new-job-msg').textContent = `등록했습니다: ${job.id}`;
        $('#new-job-text').value = '';
        views.jobs();
      } catch (e) { $('#new-job-msg').textContent = e.message; }
    });
    v.querySelectorAll('tr[data-job]').forEach((tr) => tr.addEventListener('click', () => showJob(tr.dataset.job)));
    if (state.detail) showJob(state.detail);
  },
  async decisions() {
    const rows = await api('GET', '/api/decisions?status=all');
    $('#view').innerHTML = `<div class="panel"><h2>결정 기록</h2>${rows.length ? `<table><thead><tr><th>질문</th><th>답</th><th>누가</th><th>상태</th><th>시각</th></tr></thead><tbody>
      ${rows.map((r) => { const q = JSON.parse(r.question); const a = r.answer ? JSON.parse(r.answer) : null; return `<tr><td>${esc(q.question.split('\n')[0])}</td><td>${esc(a ? (a.label ?? a.text) : '')}</td><td>${BY[r.resolved_by] ?? ''}</td><td>${r.status}</td><td class="muted">${new Date(r.created_at).toLocaleString('ko-KR')}</td></tr>`; }).join('')}
      </tbody></table>` : '<div class="empty">결정 기록이 없습니다.</div>'}</div>`;
  },
  async rules() {
    const [rules, projects] = await Promise.all([api('GET', '/api/rules'), api('GET', '/api/projects')]);
    const pname = Object.fromEntries(projects.map((p) => [p.id, p.name]));
    $('#view').innerHTML = `
      <div class="panel"><h2>규칙 추가</h2><div class="row">
        <select id="rule-scope" class="in"><option value="project">이 프로젝트만</option><option value="global">전체(모든 프로젝트)</option></select>
        <select id="rule-project" class="in">${projects.map((p) => `<option>${esc(p.name)}</option>`).join('')}</select>
        <input id="rule-text" type="text" placeholder="예: 파일 이름은 영어 소문자로" style="flex:1;min-width:240px">
        <button id="rule-add">추가</button></div>
        <p class="muted">자동으로 저장된 규칙은 그 프로젝트에만 적용됩니다. 전체 적용은 여기서 사람이 승격해야 합니다.</p></div>
      <div class="panel"><h2>규칙</h2>${rules.length ? `<table><thead><tr><th>범위</th><th>내용</th><th>출처</th><th>상태</th><th></th></tr></thead><tbody>
        ${rules.map((r) => `<tr data-rule="${r.id}"><td>${r.scope === 'global' ? '전체' : esc(pname[r.projectId] ?? '프로젝트')}</td><td>${esc(r.text)}</td><td>${r.origin === 'auto' ? '자동' : '직접'}</td><td>${{ active: '사용', proposed: '승인 대기', disabled: '끔' }[r.status]}</td>
        <td class="row">${r.scope !== 'global' ? '<button class="ghost" data-act="promote">전체로 승격</button>' : ''}${r.status === 'active' ? '<button class="ghost" data-act="disable">끄기</button>' : '<button class="ghost" data-act="enable">켜기</button>'}<button class="ghost" data-act="delete">삭제</button></td></tr>`).join('')}
      </tbody></table>` : '<div class="empty">규칙이 없습니다.</div>'}</div>`;
    $('#rule-add').addEventListener('click', async () => {
      const text = $('#rule-text').value.trim();
      if (!text) return;
      try { await api('POST', '/api/rules', { scope: $('#rule-scope').value, project: $('#rule-project').value, text }); views.rules(); } catch (e) { alert(e.message); }
    });
    $('#view').querySelectorAll('button[data-act]').forEach((b) => b.addEventListener('click', async () => {
      const id = b.closest('tr').dataset.rule;
      const a = b.dataset.act;
      if (a === 'delete') { if (!confirm('이 규칙을 지울까요?')) return; await api('DELETE', `/api/rules/${id}`); }
      else await api('PATCH', `/api/rules/${id}`, a === 'promote' ? { scope: 'global', status: 'active' } : { status: a === 'disable' ? 'disabled' : 'active' });
      views.rules();
    }));
  },
  async schedules() {
    const [{ schedules, next }, projects] = await Promise.all([api('GET', '/api/schedules'), api('GET', '/api/projects')]);
    const pname = Object.fromEntries(projects.map((p) => [p.id, p.name]));
    $('#view').innerHTML = `
      <div class="panel"><h2>일정 추가(cron)</h2><div class="row">
        <input id="sch-cron" type="text" placeholder="0 9 * * 1-5" style="width:140px">
        <select id="sch-project" class="in">${projects.map((p) => `<option>${esc(p.name)}</option>`).join('')}</select>
        <input id="sch-text" type="text" placeholder="정기적으로 할 요청" style="flex:1;min-width:240px"><button id="sch-add">추가</button></div></div>
      <div class="panel"><h2>일정</h2>${schedules.length ? `<table><thead><tr><th>cron</th><th>프로젝트</th><th>요청</th><th>다음 실행</th><th></th></tr></thead><tbody>
        ${schedules.map((s) => `<tr data-sch="${s.id}"><td class="mono">${esc(s.cron)}</td><td>${esc(pname[s.payload.projectId] ?? '')}</td><td>${esc(s.payload.request)}</td><td class="muted">${next[s.id] ? new Date(next[s.id]).toLocaleString('ko-KR') : '-'}</td><td class="row"><button class="ghost" data-act="run">지금 실행</button><button class="ghost" data-act="delete">삭제</button></td></tr>`).join('')}
      </tbody></table>` : '<div class="empty">일정이 없습니다.</div>'}</div>`;
    $('#sch-add').addEventListener('click', async () => {
      try { await api('POST', '/api/schedules', { cron: $('#sch-cron').value.trim(), project: $('#sch-project').value, text: $('#sch-text').value.trim() }); views.schedules(); } catch (e) { alert(e.message); }
    });
    $('#view').querySelectorAll('button[data-act]').forEach((b) => b.addEventListener('click', async () => {
      const id = b.closest('tr').dataset.sch;
      if (b.dataset.act === 'delete') { if (!confirm('이 일정을 지울까요?')) return; await api('DELETE', `/api/schedules/${id}`); }
      else await api('POST', `/api/schedules/${id}/run`);
      views.schedules();
    }));
  },
};

async function showJob(id) {
  state.detail = id;
  const d = await api('GET', `/api/jobs/${id}`);
  let report = '';
  if (d.hasReport) { try { report = (await api('GET', `/api/reports/${id}`)).markdown; } catch { /* 아직 없음 */ } }
  const ev = d.events.filter((e) => e.type !== 'cost').slice(-40).map((e) => {
    const p = JSON.parse(e.payload);
    const text = e.type === 'tool' ? `[${p.role}] ${p.name}` : e.type === 'decision' ? `[${p.role}] ${p.tool} ${p.level} → ${p.outcome}` : e.type === 'hook' ? `[${p.role}] 차단·확인 ${p.tool}: ${p.reason}` : `${e.type} ${JSON.stringify(p).slice(0, 160)}`;
    return `<div class="mono muted">${new Date(e.ts).toLocaleTimeString('ko-KR')} ${esc(text)}</div>`;
  }).join('');
  $('#job-detail').innerHTML = `<div class="panel" id="job-detail-panel"><h2>작업 ${esc(id)} <span class="st ${d.job.status}">${STATUS[d.job.status] ?? d.job.status}</span></h2>
    <p>${esc(d.job.request)}</p>
    <div class="row" style="margin-bottom:8px">${['queued', 'running', 'waiting_decision', 'suspended'].includes(d.job.status) ? '<button class="ghost" id="job-stop">멈추기</button>' : ''}</div>
    <h3>진행 기록</h3>${ev || '<div class="empty">기록 없음</div>'}
    ${report ? `<h3>보고서</h3><pre class="report">${esc(report)}</pre>` : ''}</div>`;
  $('#job-stop')?.addEventListener('click', async () => { await api('POST', `/api/jobs/${id}/stop`); showJob(id); });
}

function route() {
  const v = (location.hash.replace(/^#\//, '') || 'jobs').split('/')[0];
  state.view = views[v] ? v : 'jobs';
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === state.view));
  views[state.view]().catch((e) => { $('#view').innerHTML = `<div class="panel">불러오지 못했습니다: ${esc(e.message)}</div>`; });
}
window.addEventListener('hashchange', route);

// ───── 실시간 연결 ─────
let retry = 500;
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => { retry = 500; $('#conn').textContent = '연결됨'; $('#conn').className = 'conn on'; };
  ws.onclose = () => { $('#conn').textContent = '연결 끊김, 다시 연결 중'; $('#conn').className = 'conn off'; setTimeout(connect, retry = Math.min(retry * 2, 10000)); };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.serverNow) state.offset = msg.serverNow - Date.now();
    if (msg.type === 'hello') { state.decisions = msg.data.decisions; state.settings = msg.data.settings; renderSettings(); renderDock(); }
    else if (msg.type.startsWith('decision.') && msg.data?.id) upsertDecision(msg.data);
    else if (msg.type === 'settings.changed') { state.settings = msg.data; renderSettings(); api('GET', '/api/decisions').then((ds) => { state.decisions = ds; renderDock(); }); }
    else if (msg.type === 'job.updated') { if (state.view === 'jobs') views.jobs(); }
    else if (msg.type === 'server.restart_pending') { const b = $('#banner'); b.hidden = false; b.textContent = '코드가 바뀌었습니다. 실행 중인 작업이 끝나면 서버가 새 코드로 다시 시작합니다.'; }
  };
}

api('GET', '/api/settings').then((s) => { state.settings = s; renderSettings(); }).catch(() => {});
route();
connect();

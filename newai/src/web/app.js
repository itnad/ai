// newai 대시보드. 빌드 없이 브라우저가 바로 실행한다.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const STATUS = { queued: '대기', running: '실행 중', waiting_decision: '결정 대기', suspended: '이어가기 대기', done: '완료', needs_human: '사람 확인 필요', failed: '실패', cancelled: '취소' };
const BY = { human: '사람', auto: '자동', preselect: '골라 둔 답', policy: '정책' };

const state = { decisions: [], cur: 0, sel: 0, offset: 0, settings: null, jobs: [], detail: null, view: 'chat', conv: null, project: null };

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
// ───── 대화(터미널 newai와 같은 대화) ─────
function msgHtml(m) { return `<div class="msg ${m.role}" data-mid="${m.id ?? ''}">${esc(m.text)}</div>`; }
function addMsg(m) {
  const log = $('#chat-log');
  if (!log) return;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.insertAdjacentHTML('beforeend', msgHtml(m));
  if (atBottom) log.scrollTop = log.scrollHeight;
}
const note = (text) => addMsg({ role: 'note', text });
const TIMEOUT_KO = { '20s': '20초', '1m': '1분', '5m': '5분', '10m': '10분', '20m': '20분' };
const onOff = (v) => (/^(on|켜기|켬|1|true)$/i.test(v ?? '') ? true : /^(off|끄기|끔|0|false)$/i.test(v ?? '') ? false : null);

async function useConversation(conv) {
  state.conv = conv;
  const info = await api('GET', `/api/conversations/${conv.id}`);
  state.project = info.project;
  await views.chat();
}

async function webCommand(name, args, rest) {
  const proj = state.project?.name ?? '';
  switch (name) {
    case 'help': note('명령: /p 요청 · /new · /project [이름] · /rules [add 글|off ID|on ID|rm ID|promote ID] · /report [daily|작업ID] · /timeout [값] · /commit [on|off] · /clarify [on|off] · /careful [on|off] · /status · /stop [작업ID] · /open'); return;
    case 'p': if (!rest) throw new Error('사용법: /p <요청>'); return sendChat(rest, 'pipeline');
    case 'new': return useConversation(await api('POST', '/api/conversations', { project: proj }));
    case 'project': {
      const ps = await api('GET', '/api/projects');
      if (!args[0]) { note(`프로젝트: ${ps.map((p) => (p.name === proj ? `*${p.name}` : p.name)).join(', ')}`); return; }
      if (!ps.some((p) => p.name === args[0])) await api('POST', '/api/projects', { name: args[0] });
      return useConversation(await api('GET', `/api/conversations/latest?project=${encodeURIComponent(args[0])}`) || await api('POST', '/api/conversations', { project: args[0] }));
    }
    case 'timeout': {
      if (!args[0]) { note(`대기 시간: ${TIMEOUT_KO[state.settings?.timeout] ?? state.settings?.timeout}`); return; }
      state.settings = await api('PUT', '/api/settings/timeout', { value: args[0] }); renderSettings();
      note(`대기 시간을 ${TIMEOUT_KO[state.settings.timeout]}(으)로 바꿨습니다. 떠 있는 카드에도 바로 적용됩니다.`); return;
    }
    case 'clarify': case 'careful': {
      const v = onOff(args[0]);
      const f = v === null ? await api('GET', '/api/flags') : await api('PUT', '/api/flags', { [name]: v });
      note(`${name === 'clarify' ? '시작 전 핵심 질문' : '신중 모드'}: ${f[name] ? '켬' : '끔'}`); return;
    }
    case 'commit': {
      const v = onOff(args[0]);
      if (v === null) { note(`이 프로젝트 커밋: ${state.project?.commitEnabled ? '허용' : '안 함'}`); return; }
      state.project = await api('PATCH', `/api/projects/${encodeURIComponent(proj)}`, { commitEnabled: v });
      note(v ? '이 프로젝트에서 로컬 커밋을 허용합니다. push는 하지 않습니다.' : '이 프로젝트에서 커밋하지 않습니다.'); return;
    }
    case 'rules': {
      const [sub, id] = args;
      if (sub === 'add') { await api('POST', '/api/rules', { scope: 'project', project: proj, text: rest.replace(/^add\s+/, '') }); note('규칙을 추가했습니다(이 프로젝트만).'); return; }
      if (sub && id) { if (sub === 'rm') await api('DELETE', `/api/rules/${id}`); else await api('PATCH', `/api/rules/${id}`, sub === 'promote' ? { scope: 'global', status: 'active' } : { status: sub === 'off' ? 'disabled' : 'active' }); note(`규칙 ${id}: ${sub}`); return; }
      const rules = await api('GET', `/api/rules?project=${encodeURIComponent(proj)}`);
      note(rules.length ? rules.map((r) => `${r.id} [${r.scope === 'global' ? '전체' : '이 프로젝트'}] ${r.text}`).join('\n') : '규칙이 없습니다.'); return;
    }
    case 'report': {
      if (args[0] === 'daily') { note((await api('GET', '/api/reports/daily')).markdown); return; }
      let id = args[0];
      if (!id) { const jobs = await api('GET', '/api/jobs?limit=50'); id = jobs.find((j) => j.conversation_id === state.conv?.id && ['done', 'needs_human', 'failed', 'cancelled'].includes(j.status))?.id; }
      if (!id) throw new Error('이 대화에 끝난 작업이 아직 없습니다.');
      note((await api('GET', `/api/reports/${id}`)).markdown); return;
    }
    case 'status': { const h = await api('GET', '/api/health'); note(`코드 버전 서버 ${h.serverVersion} / 디스크 ${h.codeVersion} · 실행 중 ${h.activeJobs.join(', ') || '없음'} · 열린 카드 ${h.openDecisions}개`); return; }
    case 'stop': {
      const jobs = await api('GET', '/api/jobs?limit=50');
      const id = args[0] ?? jobs.find((j) => j.conversation_id === state.conv?.id && !['done', 'needs_human', 'failed', 'cancelled', 'queued'].includes(j.status))?.id;
      if (!id) throw new Error('멈출 작업이 없습니다.');
      await api('POST', `/api/jobs/${id}/stop`); note(`작업 ${id} 멈춤을 요청했습니다.`); return;
    }
    case 'open': note('지금 보고 있는 화면이 대시보드입니다.'); return;
    case 'exit': note('웹 화면에서는 창을 닫으면 됩니다. 서버와 작업은 계속됩니다.'); return;
    default: throw new Error(`모르는 명령입니다: /${name}`);
  }
}

async function sendChat(text, kind = 'chat') {
  const r = await api('POST', '/api/chat', { conversation: state.conv?.id, text, kind });
  state.conv = r.conversation;
}

// ───── 릴리스 ─────
async function releaseDetail(id) {
  const d = await api('GET', `/api/release/${id}`);
  const st = d.state || {};
  const token = d.confirmToken;
  const prepRunning = d.prep && !['done', 'needs_human', 'failed', 'cancelled'].includes(d.prep.status);
  const findings = st.findings || [];
  const locked = st.blocked && !st.acknowledgedAt;
  const v = $('#view');
  v.innerHTML = `
    <div class="panel"><h2>릴리스: ${esc(d.job.request.split('\n')[0].slice(0, 80))}</h2>
      <p class="muted">브랜치 <b class="mono">${esc(d.target.branch)}</b> · 기준 ${esc(d.target.base ? d.target.base.slice(0, 8) : '없음')} · 원격 ${esc(d.target.remote ?? '없음')} ${d.target.remoteUrl ? `(${esc(d.target.remoteUrl)})` : ''} · 커밋 ${d.info.ahead}개</p>
      <p>${st.pushedAt ? `<span class="ok">push 완료</span> ${esc(new Date(st.pushedAt).toLocaleString('ko-KR'))}` : '<span class="muted">아직 push하지 않음</span>'} ${st.prUrl ? ` · PR <a href="${esc(st.prUrl)}" target="_blank" rel="noopener">${esc(st.prUrl)}</a>` : ''}</p>
      <div class="row">
        <button id="rel-prepare" class="ghost" ${prepRunning ? 'disabled' : ''}>${prepRunning ? '검토 준비 중…' : st.preparedAt ? '검토 다시 준비' : '릴리스 검토 준비(리뷰·정리)'}</button>
        <button id="rel-push" class="danger" ${!st.preparedAt || locked || st.pushedAt ? 'disabled' : ''}>push</button>
        <button id="rel-pr" ${!st.pushedAt || st.prUrl || !d.target.github ? 'disabled' : ''}>PR 만들기</button>
      </div>
      <div id="rel-confirm"></div>
      ${locked ? `<div class="confirm-box" id="rel-locked"><b class="bad">보안 지적(높음)이 있어 push가 잠겨 있습니다.</b><p>아래 지적을 읽고 직접 확인했으면 체크하세요.</p><label><input type="checkbox" id="rel-ack-check"> 보안 지적을 확인했습니다</label> <button id="rel-ack" disabled>확인</button></div>` : ''}
    </div>
    <div class="panel"><h2>품질·보안 리뷰</h2>${st.preparedAt ? (findings.length ? findings.map((f) => `<div class="finding ${f.severity === '높음' ? 'high' : ''}">[${esc(f.severity)}/${esc(f.category)}] ${esc(f.location)}: ${esc(f.content)}</div>`).join('') : '<div class="ok">지적 없음</div>') : '<div class="muted">릴리스 검토 준비를 하면 채워집니다.</div>'}</div>
    <div class="panel"><h2>릴리스 정리(PR 초안)</h2>${st.preparedAt ? `
      <label class="muted">제목</label><input id="pr-title" type="text" style="width:100%" value="${esc(st.prTitle ?? '')}">
      <label class="muted">본문</label><textarea id="pr-body" style="min-height:140px">${esc(st.prBody ?? '')}</textarea>
      ${(st.humanItems || []).length ? `<h3>사람이 확인할 항목</h3>${st.humanItems.map((h) => `<div>- ${esc(h)}</div>`).join('')}` : ''}` : '<div class="muted">릴리스 검토 준비를 하면 채워집니다.</div>'}</div>
    <div class="panel"><h2>검증 결과</h2>${d.verdicts.length ? d.verdicts.map((x) => `<div>${x.attempt}번째: <b class="${x.overall === 'pass' ? 'ok' : 'bad'}">${x.overall === 'pass' ? '통과' : '실패'}</b> ${x.criteria.map((c) => `${esc(c.name)}=${c.pass ? '통과' : '실패'}`).join(', ')}</div>`).join('') : '<div class="muted">기록 없음</div>'}</div>
    <div class="panel"><h2>결정 기록</h2>${d.decisions.length ? d.decisions.map((x) => { const q = JSON.parse(x.question); const a = x.answer ? JSON.parse(x.answer) : null; return `<div>${esc(q.question.split('\n')[0])} → <b>${esc(a ? (a.label ?? a.text) : '-')}</b> <span class="muted">(${BY[x.resolved_by] ?? ''})</span></div>`; }).join('') : '<div class="muted">없음</div>'}</div>
    <div class="panel"><h2>변경 내용</h2><pre class="mono">${esc(d.info.diffstat)}</pre>${d.info.uncommitted.length ? `<p class="bad">커밋하지 않은 변경 ${d.info.uncommitted.length}개(push에 들어가지 않음)</p>` : ''}<details><summary>diff 보기${d.info.truncated ? ' (길어서 일부만)' : ''}</summary><pre class="diff">${esc(d.info.diff)}</pre></details></div>`;
  $('#rel-prepare').addEventListener('click', async () => { await api('POST', `/api/release/${id}/prepare`); releaseDetail(id); });
  const ackCheck = $('#rel-ack-check');
  if (ackCheck) {
    ackCheck.addEventListener('change', () => { $('#rel-ack').disabled = !ackCheck.checked; });
    $('#rel-ack').addEventListener('click', async () => { await api('POST', `/api/release/${id}/ack`, { confirmToken: token }); releaseDetail(id); });
  }
  const confirmBox = (title, detail, run) => {
    $('#rel-confirm').innerHTML = `<div class="confirm-box"><b>${esc(title)}</b><p>${esc(detail)}</p><div class="row"><button class="danger" id="rel-go">실행</button><button class="ghost" id="rel-cancel">취소</button></div><div id="rel-out" class="mono"></div></div>`;
    $('#rel-cancel').addEventListener('click', () => { $('#rel-confirm').innerHTML = ''; });
    $('#rel-go').addEventListener('click', async () => {
      $('#rel-go').disabled = true;
      try { await run(); releaseDetail(id); } catch (e) { $('#rel-out').textContent = e.message; }
    });
  };
  $('#rel-push').addEventListener('click', () => confirmBox(`원격 ${d.target.remote}에 ${d.target.branch} 브랜치를 push합니다.`, '되돌리기 어려운 일입니다. 변경 내용과 리뷰를 확인했으면 실행을 누르세요.', () => api('POST', `/api/release/${id}/push`, { confirmToken: token })));
  $('#rel-pr').addEventListener('click', () => confirmBox(`${d.target.github ? `${d.target.github.owner}/${d.target.github.repo}` : ''}에 PR을 만듭니다.`, '위 제목과 본문으로 만듭니다.', () => api('POST', `/api/release/${id}/pr`, { confirmToken: token, title: $('#pr-title')?.value, body: $('#pr-body')?.value })));
}

const views = {
  async release() {
    const id = location.hash.split('/')[2];
    if (id) return releaseDetail(id);
    const rows = await api('GET', '/api/release');
    $('#view').innerHTML = `<div class="panel"><h2>릴리스 대기</h2><p class="muted">push와 PR은 여기서 사람이 버튼으로 합니다. 에이전트는 push할 수 없습니다.</p>${rows.length ? `<table><thead><tr><th>요청</th><th>프로젝트</th><th>브랜치</th><th>커밋</th><th>상태</th></tr></thead><tbody>
      ${rows.map((r) => `<tr class="click" data-rel="${r.id}"><td>${esc(r.request.slice(0, 70))}</td><td>${esc(r.project)}</td><td class="mono">${esc(r.branch)}</td><td>${r.ahead}</td><td>${r.prUrl ? 'PR 만듦' : r.pushed ? 'push 완료' : r.blocked ? '<span class="bad">보안 확인 필요</span>' : r.prepared ? '검토 준비됨' : '검토 전'}</td></tr>`).join('')}
      </tbody></table>` : '<div class="empty">릴리스할 작업이 없습니다. 커밋이 있는 저장소에서 끝난 작업이 여기에 나옵니다.</div>'}</div>`;
    document.querySelectorAll('tr[data-rel]').forEach((tr) => tr.addEventListener('click', () => { location.hash = `#/release/${tr.dataset.rel}`; }));
  },
  async servers() {
    const d = await api('GET', '/api/servers');
    $('#view').innerHTML = `<div class="panel"><h2>서버 검토</h2><p class="muted">데이터 폴더의 servers.yaml에 등록한 서버를 점검합니다. 문제가 있으면 원인을 정리해 보고서에 남깁니다.</p>
      ${d.error ? `<p class="bad">${esc(d.error)}</p>` : ''}
      <div class="row" style="margin-bottom:8px"><button id="srv-all">전체 지금 점검</button><button class="ghost" id="srv-reload">설정 다시 읽기</button></div>
      ${d.servers.length ? `<table><thead><tr><th>서버</th><th>주소</th><th>마지막 결과</th><th>일정</th><th></th></tr></thead><tbody>
      ${d.servers.map((s) => { const l = s.last; const okv = l && l.health.ok && !l.log.problems.length; return `<tr data-srv="${esc(s.name)}"><td>${esc(s.name)}</td><td class="mono">${esc(s.url)}</td><td>${l ? `<span class="${okv ? 'ok' : 'bad'}">${okv ? '정상' : '문제'}</span> ${esc([...l.health.problems, ...l.log.problems].join(', '))} <span class="muted">${esc(new Date(l.checkedAt).toLocaleString('ko-KR'))}</span>` : '<span class="muted">아직 없음</span>'}</td><td class="mono">${esc(s.schedule ?? '-')}</td><td><button class="ghost" data-act="check">점검</button></td></tr>`; }).join('')}
      </tbody></table>` : '<div class="empty">등록된 서버가 없습니다.</div>'}</div>`;
    $('#srv-all').addEventListener('click', async () => { const j = await api('POST', '/api/servers/check', {}); $('#srv-all').textContent = `점검 시작: ${j.id}`; });
    $('#srv-reload').addEventListener('click', async () => { await api('POST', '/api/servers/reload'); views.servers(); });
    document.querySelectorAll('tr[data-srv] button[data-act=check]').forEach((b) => b.addEventListener('click', async () => { await api('POST', '/api/servers/check', { name: b.closest('tr').dataset.srv }); b.textContent = '점검 중'; }));
  },
  async chat() {
    if (!state.conv) {
      state.conv = await api('GET', '/api/conversations/latest') || await api('POST', '/api/conversations', {});
      state.project = (await api('GET', `/api/conversations/${state.conv.id}`)).project;
    }
    const msgs = await api('GET', `/api/conversations/${state.conv.id}/messages?limit=300`);
    $('#view').innerHTML = `
      <div class="chat-head"><strong>대화</strong><span class="muted">프로젝트 <b id="chat-project">${esc(state.project?.name ?? '')}</b> · ${esc(state.conv.id)}</span>
        <button class="ghost" id="chat-new">새 대화</button><span class="muted">터미널의 newai와 같은 대화입니다.</span></div>
      <div id="chat-log">${msgs.map(msgHtml).join('') || '<div class="msg note">새 대화입니다. 무엇을 만들까요?</div>'}</div>
      <div class="chat-input"><textarea id="chat-input" placeholder="요청을 쓰고 Enter (줄바꿈은 Shift+Enter, 명령은 /help). 작업 중이면 다음 요청으로 예약됩니다."></textarea><button id="chat-send">보내기</button></div>`;
    const log = $('#chat-log');
    log.scrollTop = log.scrollHeight;
    const input = $('#chat-input');
    const submit = async () => {
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      try {
        const m = /^\/(\S+)\s*([\s\S]*)$/.exec(text);
        if (m && !text.startsWith('//')) { const rest = m[2].trim(); await webCommand(m[1].toLowerCase(), rest ? rest.split(/\s+/) : [], rest); }
        else await sendChat(text);
      } catch (e) { note(`오류: ${e.message}`); }
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
      if (e.key === 'Escape') input.blur();
    });
    $('#chat-send').addEventListener('click', submit);
    $('#chat-new').addEventListener('click', () => webCommand('new', [], ''));
    if (!state.decisions.length) input.focus();
  },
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
  const v = (location.hash.replace(/^#\//, '') || 'chat').split('/')[0];
  state.view = views[v] ? v : 'chat';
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
    else if (msg.type.startsWith('decision.') && msg.data?.id) {
      const isNew = msg.type === 'decision.created';
      upsertDecision(msg.data);
      // 새 카드가 뜨고 입력 칸이 비어 있으면 카드 키보드 조작이 바로 되도록 초점을 뺀다.
      const inp = document.activeElement;
      if (isNew && inp && inp.id === 'chat-input' && !inp.value) inp.blur();
    }
    else if (msg.type === 'message.created') { if (state.view === 'chat' && msg.data.conversationId === state.conv?.id) addMsg(msg.data); }
    else if (msg.type === 'settings.changed') { state.settings = msg.data; renderSettings(); api('GET', '/api/decisions').then((ds) => { state.decisions = ds; renderDock(); }); }
    else if (msg.type === 'job.updated') { if (state.view === 'jobs') views.jobs(); if ((state.view === 'release' && !$('#rel-confirm')?.innerHTML) || state.view === 'servers') route(); }
    else if (msg.type === 'release.updated') { if (state.view === 'release') route(); }
    else if (msg.type === 'server.restart_pending') { const b = $('#banner'); b.hidden = false; b.textContent = '코드가 바뀌었습니다. 실행 중인 작업이 끝나면 서버가 새 코드로 다시 시작합니다.'; }
  };
}

api('GET', '/api/settings').then((s) => { state.settings = s; renderSettings(); }).catch(() => {});
route();
connect();

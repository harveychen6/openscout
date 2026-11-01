import { previousDay, type Db, shanghaiDay } from './db.js';
import type { Session } from './auth.js';
import { calculateGrowth, loadGrowth, growthWindows, type GrowthWindow, type StarGrowth } from './growth.js';
import { classifyDailyGrowth, type RadarFilters } from './radar-filters.js';

export const statusLabels: Record<string, string> = {
  backlog: '待调研', researching: '调研中', selected: '已选题', writing: '制作中', published: '已发布', rejected: '已放弃',
};
const runLabels: Record<string, string> = { running: '运行中', succeeded: '成功', partial: '部分失败', failed: '失败', interrupted: '已中断' };
export const escapeHtml = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const e = escapeHtml;
const repoPath = (name: string) => `/projects/${name.split('/').map(encodeURIComponent).join('/')}`;
const time = (value: unknown) => value ? e(new Date(String(value)).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })) : '—';
export const csrfInput = (session: Session) => `<input type="hidden" name="csrf" value="${e(session.csrf)}">`;
export function layout(title: string, content: string, session?: Session): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(title)} · OpenScout</title><link rel="stylesheet" href="/style.css"></head><body>
    <header><a class="brand" href="/">OpenScout <small>v0.2</small></a>${session ? `<nav aria-label="主导航"><a href="/">今日雷达</a><a href="/topics">付费教程选题</a><a href="/runs">扫描状态</a></nav><form method="post" action="/logout">${csrfInput(session)}<button class="quiet">退出登录</button></form>` : ''}</header>
    <main><h1>${e(title)}</h1>${content}</main><footer>OpenScout · 数据日期与时间采用 Asia/Shanghai · 元数据初筛不代表商业验证</footer></body></html>`;
}
export function loginPage(message = '') {
  return layout('登录管理后台', `<section class="login panel"><p>经 SSH 隧道访问你的私有 GitHub 选题工作台。</p>${message ? `<p role="alert" class="error">${e(message)}</p>` : ''}<form method="post" action="/login"><label>管理密码<input name="password" type="password" autocomplete="current-password" required maxlength="256"></label><button>登录</button></form></section>`);
}
const signed = (n: number) => `${n >= 0 ? '+' : ''}${n}`;
const growthLabels: Record<StarGrowth['status'], string> = {
  complete: '观测完整', incomplete: '中间缺日', insufficient_history: '历史不足',
  missing_baseline: '缺少基线快照', missing_current: '缺少目标日快照',
};
function growthCell(g: StarGrowth, n: GrowthWindow): string {
  const missing = n === 1 ? '暂无昨日快照 · ' : '';
  const value = g.delta === null ? `<span class="muted">${missing}${growthLabels[g.status]}</span>`
    : `${signed(g.delta)}<br><small>增长率 ${g.rate === null ? '基线为 0' : `${(g.rate * 100).toFixed(2)}%`}</small>`;
  return `${value}<br><small>覆盖 ${g.observedDays}/${g.expectedDays}（${(g.coverage * 100).toFixed(1)}%） · ${growthLabels[g.status]}</small>`;
}
interface RadarRow { full_name: string; description: string; language: string; stars: number; status: string | null }
export function radarPage(db: Db, session: Session, day = shanghaiDay(), window: GrowthWindow = 1, filters: RadarFilters = {}) {
  const rows = db.prepare(`SELECT r.full_name,r.description,r.language,s.stars,t.status
    FROM snapshots s JOIN repositories r ON r.full_name=s.full_name
    LEFT JOIN topics t ON t.full_name=s.full_name WHERE s.day=?`).all(day) as RadarRow[];
  const metrics = loadGrowth(db, day);
  rows.sort((a, b) => {
    const x = metrics.get(a.full_name)![window].delta, y = metrics.get(b.full_name)![window].delta;
    if (x === null && y !== null) return 1;
    if (x !== null && y === null) return -1;
    return (y ?? 0) - (x ?? 0) || b.stars - a.stars || (a.full_name < b.full_name ? -1 : a.full_name > b.full_name ? 1 : 0);
  });
  const latest = db.prepare('SELECT max(day) AS day FROM snapshots').get() as { day: string | null };
  const active = filters.minDelta !== undefined || filters.minRatePercent !== undefined;
  const matched: RadarRow[] = [], pending: RadarRow[] = [];
  for (const row of rows) {
    const result = classifyDailyGrowth(metrics.get(row.full_name)![1], filters);
    if (result === 'matched') matched.push(row);
    if (result === 'pending') pending.push(row);
  }
  const clearUrl = `/?day=${e(day)}&amp;window=${window}`;
  const table = (items: RadarRow[]) => `<div class="table-wrap"><table><thead><tr><th>项目</th><th>语言</th><th>Star</th>${growthWindows.map(n => `<th>${n} 日${n === 1 ? '（较昨日）' : ''}增长</th>`).join('')}<th>选题状态</th></tr></thead><tbody>${items.map(r => `<tr><td><a href="${repoPath(r.full_name)}">${e(r.full_name)}</a><p class="description">${e(r.description)}</p></td><td>${e(r.language || '—')}</td><td>${r.stars}</td>${growthWindows.map(n => `<td>${growthCell(metrics.get(r.full_name)![n], n)}</td>`).join('')}<td><span class="badge">${e(statusLabels[r.status || 'backlog'])}</span></td></tr>`).join('')}</tbody></table></div>`;
  return layout(day === shanghaiDay() ? '今日雷达' : '历史雷达', `<div class="intro"><p>发现值得调研的工具，为 39–99 元中文部署教程建立候选池。</p><form method="get"><label>快照日期<input type="date" name="day" value="${e(day)}" required></label><label>增长排序<select name="window">${growthWindows.map(n => `<option value="${n}"${window === n ? ' selected' : ''}>${n} 日净增长</option>`).join('')}</select></label><label>最低 1 日 Star 增量<input type="number" name="min_delta" min="0" step="1" max="${Number.MAX_SAFE_INTEGER}" value="${e(filters.minDelta ?? '')}" placeholder="不限"></label><label>最低 1 日增长率（%）<input type="number" name="min_rate" min="0" step="0.01" max="${Number.MAX_SAFE_INTEGER}" value="${e(filters.minRatePercent ?? '')}" placeholder="不限"></label><button>查看</button>${active ? `<a href="${clearUrl}">清除筛选</a>` : ''}</form></div>
    <div class="stats"><section class="panel"><strong>${rows.length}</strong><span>当日候选</span></section><section class="panel"><strong>${rows.filter(r => metrics.get(r.full_name)![1].delta !== null).length}</strong><span>可比较昨日 Star</span></section><section class="panel"><strong>39–99 元</strong><span>目标教程售价</span></section></div>
    <p>${growthWindows.map(n => `${n} 日可比较候选：${rows.filter(r => metrics.get(r.full_name)![n].delta !== null).length}/${rows.length}`).join(' · ')}</p>
    <p class="notice">按 ${window} 日净增长排序：可比较项目优先，其次按净增长、当日总 Star 降序及仓库名升序。仅使用精确日期的真实快照；覆盖率为窗口内快照天数 /（天数 + 1），包括两端。中间缺日仍可计算两端净增长，不代表连续增长；缺基线不推算。同日重扫更新当天快照。中文教程供给、部署门槛和付费需求均需人工验证。</p>
    <p class="muted">筛选始终针对 1 日增长，两个条件同时填写时须同时满足；排序窗口可独立切换。这里只筛选已采集的候选池，中文教程稀缺性尚需核查，命中不代表已确认涨星异常或适合售卖。</p>
    ${active ? `<p role="status">符合条件：${matched.length} · 待观察：${pending.length} · 未达到条件：${rows.length - matched.length - pending.length}。条件：最低 1 日增量 ${filters.minDelta === undefined ? '不限' : e(filters.minDelta)}；最低 1 日增长率 ${filters.minRatePercent === undefined ? '不限' : e(filters.minRatePercent) + '%'}。上方统计为当日全部候选。</p>` : ''}
    ${rows.length ? `<section id="radar-matches">${active ? '<h2>符合筛选条件的候选</h2>' : ''}${matched.length ? table(matched) : `<section class="panel empty"><h3>暂无符合筛选条件的候选</h3><p>可降低条件或<a href="${clearUrl}">清除筛选</a>；缺少筛选所需数据的项目见待观察。</p></section>`}</section>${pending.length ? `<details id="radar-pending"><summary>待观察（${pending.length}）：筛选所需数据不足</summary><p>缺少精确日期快照或基线为 0，无法判断所填条件；不等于零增长或热度低。请查看每项的增长和覆盖说明。</p>${table(pending)}</details>` : ''}` : `<section class="panel empty"><h2>此日期暂无候选</h2><p>可前往<a href="/runs">扫描状态</a>运行采集，或查看历史快照。</p>${latest.day ? `<a href="/?day=${e(latest.day)}&amp;window=${window}">查看最近一次快照 ${e(latest.day)}</a>` : ''}</section>`}`, session);
}
interface Topic { status: string; price: number; chinese_evidence: string; deployment_evidence: string; notes: string; updated_at?: string }
interface Snapshot { day: string; stars: number }
export function projectPage(db: Db, session: Session, name: string, saved = false): string | null {
  const repo = db.prepare('SELECT * FROM repositories WHERE full_name=?').get(name) as { full_name: string; description: string; language: string; stars: number; last_seen: string; updated_at: string } | undefined;
  if (!repo) return null;
  const snapshots = db.prepare('SELECT day,stars FROM snapshots WHERE full_name=? ORDER BY day').all(name) as Snapshot[];
  const latestDay = snapshots.at(-1)?.day;
  const growth = latestDay ? calculateGrowth(snapshots, latestDay) : null;
  const analyses = db.prepare('SELECT day,report_json FROM analyses WHERE full_name=? ORDER BY day DESC LIMIT 10').all(name) as { day: string; report_json: string }[];
  const topic = (db.prepare('SELECT * FROM topics WHERE full_name=?').get(name) as Topic | undefined) || { status: 'backlog', price: 59, chinese_evidence: '', deployment_evidence: '', notes: '' };
  let chart = '<p>暂无 Star 快照。</p>';
  if (snapshots.length) {
    const first = Date.parse(snapshots[0].day), last = Date.parse(snapshots.at(-1)!.day);
    const min = Math.min(...snapshots.map(s => s.stars)), max = Math.max(...snapshots.map(s => s.stars));
    const points = snapshots.map(s => `${30 + (Date.parse(s.day) - first) / (last - first || 1) * 740},${170 - (s.stars - min) / (max - min || 1) * 140}`);
    chart = `<svg viewBox="0 0 800 210" role="img" aria-label="${e(name)} 的 Star 历史；具体数值见下表"><line x1="30" y1="180" x2="770" y2="180" stroke="#94a3b8"/><polyline points="${points.join(' ')}" fill="none" stroke="#2563eb" stroke-width="3"/>${points.map(p => { const [x, y] = p.split(','); return `<circle cx="${x}" cy="${y}" r="4" fill="#2563eb"/>`; }).join('')}<text x="30" y="205">${e(snapshots[0].day)}</text><text x="650" y="205">${e(snapshots.at(-1)!.day)}</text></svg>`;
  }
  return layout(name, `<p class="description">${e(repo.description)}</p><p><a href="https://github.com/${e(name)}" target="_blank" rel="noopener noreferrer">在 GitHub 查看 ↗</a> · ${e(repo.language || '未知语言')} · 最近观测 ${e(repo.last_seen)}</p>
    <p class="notice">当前资料仅来自仓库元数据。中文教程是否稀缺、部署是否有门槛以及许可证是否允许，均未自动核实。</p>
    ${growth ? `<section class="panel"><h2>真实 Star 增长 · 截至 ${e(latestDay)}</h2><p>使用最近实际观测日与精确基线比较；覆盖率包含两端，缺失日期不插值。</p><div class="table-wrap"><table><thead><tr><th>窗口</th><th>基线日期</th><th>净增长 / 增长率 / 覆盖率</th></tr></thead><tbody>${growthWindows.map(n => `<tr><td>${n} 日</td><td>${growth[n].baselineDay}</td><td>${growthCell(growth[n], n)}</td></tr>`).join('')}</tbody></table></div></section>` : ''}
    <div class="columns"><section class="panel"><h2>Star 历史</h2><p>按实际观测日绘制，缺失日期不插值。只有相邻日快照才计算日增量。</p>${chart}<div class="table-wrap"><table><thead><tr><th>日期</th><th>Star</th><th>较昨日</th></tr></thead><tbody>${snapshots.map((s, i) => { const prev = snapshots[i - 1]; const diff = prev?.day === previousDay(s.day) ? s.stars - prev.stars : null; return `<tr><td>${e(s.day)}</td><td>${s.stars}</td><td>${diff === null ? '无相邻日数据' : `${diff >= 0 ? '+' : ''}${diff}`}</td></tr>`; }).join('')}</tbody></table></div></section>
    <section class="panel"><h2>付费教程选题</h2>${saved ? '<p role="status" class="success">选题已保存。</p>' : ''}<form method="post" action="${repoPath(name)}/topic">${csrfInput(session)}
    <label>选题状态<select name="status">${Object.entries(statusLabels).map(([value, label]) => `<option value="${value}"${topic.status === value ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
    <label>计划售价（元，39–99）<input name="price" type="number" min="39" max="99" step="1" value="${topic.price}" required></label>
    <label>中文教程供给调研<textarea name="chinese_evidence" maxlength="5000" rows="4" placeholder="记录搜索日期、关键词、链接及已有教程质量；未调查请留空">${e(topic.chinese_evidence)}</textarea></label>
    <label>部署门槛与验证记录<textarea name="deployment_evidence" maxlength="5000" rows="4" placeholder="记录环境、遇到的问题、复现步骤和许可证检查；不要填写密码">${e(topic.deployment_evidence)}</textarea></label>
    <label>选题备注<textarea name="notes" maxlength="5000" rows="4">${e(topic.notes)}</textarea></label><button>保存选题</button></form>${topic.updated_at ? `<p class="muted">更新于 ${time(topic.updated_at)}</p>` : ''}</section></div>
    <section class="panel"><h2>AI 元数据初筛</h2><p>以下为未核实的建议，不构成中文供给、部署难度或商业价值的证据。</p>${analyses.length ? analyses.map(a => { let text = a.report_json; try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* Keep legacy malformed records readable. */ } return `<details><summary>${e(a.day)} 的分析</summary><pre>${e(text)}</pre></details>`; }).join('') : '<p class="muted">暂无分析。未配置 LLM 时仍可采集并管理选题。</p>'}</section>`, session);
}
export function topicsPage(db: Db, session: Session, filter: string) {
  const rows = db.prepare(`SELECT t.*,r.description FROM topics t JOIN repositories r ON r.full_name=t.full_name
    WHERE (?='' OR t.status=?) ORDER BY t.updated_at DESC,t.full_name`).all(filter, filter) as (Topic & { full_name: string; description: string })[];
  return layout('付费教程选题', `<p>只展示已保存的选题。新候选请从雷达或项目详情加入；调研证据由人工维护。</p><form class="filter" method="get"><label>状态<select name="status"><option value="">全部</option>${Object.entries(statusLabels).map(([v, l]) => `<option value="${v}"${filter === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label><button>筛选</button></form>
    ${rows.length ? `<div class="table-wrap"><table><thead><tr><th>项目</th><th>状态</th><th>计划售价</th><th>调研记录</th><th>更新时间</th></tr></thead><tbody>${rows.map(r => `<tr><td><a href="${repoPath(r.full_name)}">${e(r.full_name)}</a><p class="description">${e(r.description)}</p></td><td><span class="badge">${e(statusLabels[r.status])}</span></td><td>¥${r.price}</td><td>中文供给：${r.chinese_evidence ? '有记录' : '待调研'}<br>部署门槛：${r.deployment_evidence ? '有记录' : '待验证'}</td><td>${time(r.updated_at)}</td></tr>`).join('')}</tbody></table></div>` : '<section class="panel empty">暂无符合条件的选题。</section>'}`, session);
}
export function runsPage(db: Db, session: Session) {
  const rows = db.prepare('SELECT * FROM scan_runs ORDER BY started_at DESC LIMIT 50').all() as { id: string; status: string; started_at: string; finished_at: string | null; candidates: number; analyzed: number; query_errors: number; analysis_errors: number; report_path: string | null; message: string }[];
  return layout('扫描运行状态', `<div class="intro"><p>CLI 与 Web 共享运行记录，同一时间只允许一次扫描。运行中请刷新本页查看结果。</p><form method="post" action="/scans">${csrfInput(session)}<button${rows.some(r => r.status === 'running') ? ' disabled' : ''}>运行一次扫描</button></form></div>
    <p class="notice">GitHub 请求全部失败会标记失败；部分查询或 AI 分析失败会标记部分失败。无 LLM 配置时正常跳过 AI，不视为失败。</p>
    ${rows.length ? `<div class="table-wrap"><table><thead><tr><th>状态 / 运行 ID</th><th>开始 / 结束（上海）</th><th>候选 / AI</th><th>失败次数</th><th>报告与说明</th></tr></thead><tbody>${rows.map(r => `<tr><td><span class="badge ${e(r.status)}">${e(runLabels[r.status] || r.status)}</span><small class="run-id">${e(r.id)}</small></td><td>${time(r.started_at)}<br>${time(r.finished_at)}</td><td>${r.candidates} / ${r.analyzed}</td><td>GitHub ${r.query_errors}<br>AI ${r.analysis_errors}</td><td>${r.report_path ? `<a href="/runs/${encodeURIComponent(r.id)}/report">下载 Markdown</a><p class="muted">同日重扫会覆盖当日报告</p>` : ''}<p>${e(r.message)}</p></td></tr>`).join('')}</tbody></table></div>` : '<section class="panel empty">暂无扫描记录。v0.1 的历史快照和分析仍可查看；升级后开始记录运行状态。</section>'}`, session);
}
export const stylesheet = `:root{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#172b4d;background:#f3f6fb;line-height:1.6;color-scheme:light}*{box-sizing:border-box}body{margin:0}header{display:flex;align-items:center;gap:2rem;flex-wrap:wrap;padding:1rem max(1.5rem,calc((100vw - 1280px)/2));background:#102543;color:#fff}a{color:#185dc1;text-underline-offset:3px}header a{color:#fff;text-decoration:none}.brand{font-size:1.4rem;font-weight:750;white-space:nowrap}small{font-size:.75rem;font-weight:normal}nav{display:flex;gap:1.3rem;flex:1}main{max-width:1280px;margin:2rem auto;padding:0 1.5rem;min-height:70vh}h1{font-size:1.9rem}h2{font-size:1.25rem}p{overflow-wrap:anywhere}.panel{background:#fff;border:1px solid #dbe3ef;border-radius:12px;padding:1.5rem;margin-bottom:1.4rem}.intro{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap}.intro form,.filter{display:flex;gap:.7rem;align-items:end}.intro form{flex-wrap:wrap;max-width:100%}.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:1rem;margin-top:1.3rem}.stats strong,.stats span{display:block}.stats strong{font-size:1.7rem}.stats span,.muted,.description{color:#51647d}.description{max-width:45rem;white-space:pre-wrap;font-size:.9rem}.notice{border-left:4px solid #dbab47;background:#fff8e8;padding:1rem}.table-wrap{overflow-x:auto;background:white;border-radius:10px;border:1px solid #dbe3ef}table{width:100%;border-collapse:collapse;text-align:left}th{background:#eaf0f8;font-size:.85rem;white-space:nowrap}th,td{padding:1rem;border-bottom:1px solid #e4eaf2;vertical-align:top}td:first-child a{font-weight:650}label{display:block;font-size:.9rem;font-weight:600}input,select,textarea{display:block;width:100%;border:1px solid #9aabc3;border-radius:6px;padding:.65rem;font:inherit;background:white;color:inherit;margin:.3rem 0 1rem}textarea{resize:vertical}button{border:0;border-radius:6px;padding:.7rem 1rem;background:#1c5dc4;color:#fff;font:inherit;font-weight:600;cursor:pointer;white-space:nowrap}button:disabled{opacity:.5;cursor:wait}.quiet{background:transparent;border:1px solid #91a7c8}.intro input,.intro select,.filter select{margin-bottom:0}.badge{display:inline-block;padding:.15rem .65rem;border-radius:20px;background:#e9effa;white-space:nowrap}.failed,.interrupted{color:#9b2037;background:#fce8ed}.partial{background:#fff2ce;color:#715300}.succeeded{background:#dff4e9;color:#11643f}.run-id{display:block;font-family:monospace;max-width:11rem;overflow-wrap:anywhere;margin-top:.5rem}.columns{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr);gap:1.5rem}.columns>section{min-width:0}svg{width:100%;height:auto}svg text{font-size:12px;fill:#51647d}pre{background:#f3f6fb;padding:1rem;white-space:pre-wrap;overflow-wrap:anywhere}details{padding:.8rem 0}.empty{text-align:center;padding:3rem}.login{max-width:460px;margin:3rem auto}.error{color:#9b2037}.success{color:#11643f}footer{padding:2rem;text-align:center;font-size:.8rem;color:#51647d}:focus-visible{outline:3px solid #d59110;outline-offset:3px}@media(max-width:760px){header{gap:1rem;padding:1rem}nav{order:3;flex-basis:100%;gap:1rem}header form{margin-left:auto}.stats,.columns{grid-template-columns:1fr}.stats{gap:0}.stats .panel{margin-bottom:.6rem}.intro{align-items:stretch}main{padding:0 1rem;margin-top:1rem}td,th{padding:.7rem}h1{font-size:1.5rem}}`;


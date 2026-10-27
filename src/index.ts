import 'dotenv/config';
import Database from 'better-sqlite3';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const now=new Date();
const dataDir=process.env.DATA_DIR||'./data';mkdirSync(dataDir,{recursive:true});
const db=new Database(join(dataDir,'openscout.db'));
db.pragma('journal_mode = WAL');
db.exec(`CREATE TABLE IF NOT EXISTS repositories(full_name TEXT PRIMARY KEY,description TEXT,html_url TEXT,language TEXT,stars INTEGER,updated_at TEXT,last_seen TEXT);
CREATE TABLE IF NOT EXISTS snapshots(full_name TEXT,day TEXT,stars INTEGER,PRIMARY KEY(full_name,day));
CREATE TABLE IF NOT EXISTS analyses(full_name TEXT,day TEXT,report_json TEXT,PRIMARY KEY(full_name,day));`);
const daysAgo=(n:number)=>new Date(Date.now()-n*86400000).toISOString().slice(0,10);
const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
const headers:Record<string,string>={'Accept':'application/vnd.github+json','User-Agent':'OpenScout/0.1','X-GitHub-Api-Version':'2022-11-28'};
if(process.env.GITHUB_TOKEN)headers.Authorization=`Bearer ${process.env.GITHUB_TOKEN}`;
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function fetchJson(url:string,opts?:RequestInit){for(let attempt=0;attempt<3;attempt++){const res=await fetch(url,{...opts,signal:AbortSignal.timeout(25000)});if(res.ok)return res.json();if((res.status===429||res.status>=500)&&attempt<2){await sleep(1500*(attempt+1));continue;}throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0,250)}`)}throw Error('retry exhausted')}
const queries=[`created:>${daysAgo(30)} stars:>20 archived:false`,`pushed:>${daysAgo(7)} stars:>100 archived:false topic:ai-agent`];
const repoMap=new Map<string,any>();
for(const q of queries){const url=new URL('https://api.github.com/search/repositories');url.searchParams.set('q',q);url.searchParams.set('sort','stars');url.searchParams.set('order','desc');url.searchParams.set('per_page','50');try{const result=await fetchJson(url.toString(),{headers});for(const r of result.items||[])repoMap.set(r.full_name,r)}catch(e){console.error('GitHub query failed:',q,e)}}
const repos=[...repoMap.values()].filter(r=>!r.fork).slice(0,Number(process.env.MAX_CANDIDATES||30));
const saveRepo=db.prepare('INSERT INTO repositories(full_name,description,html_url,language,stars,updated_at,last_seen) VALUES(?,?,?,?,?,?,?) ON CONFLICT(full_name) DO UPDATE SET description=excluded.description,html_url=excluded.html_url,language=excluded.language,stars=excluded.stars,updated_at=excluded.updated_at,last_seen=excluded.last_seen');
const saveSnapshot=db.prepare('INSERT OR REPLACE INTO snapshots(full_name,day,stars) VALUES(?,?,?)');
for(const r of repos){saveRepo.run(r.full_name,r.description||'',r.html_url,r.language||'',r.stargazers_count,r.updated_at,day);saveSnapshot.run(r.full_name,day,r.stargazers_count)}
async function analyze(r:any){const key=process.env.LLM_API_KEY,model=process.env.LLM_MODEL;if(!key||!model)return null;
 const prompt=`仅依据提供的仓库元数据做初筛。不要声称已验证中文内容稀缺、付费需求或部署成功。返回JSON对象，字段summary,users,opportunities(字符串数组),risks(字符串数组),next_step,confidence(0-1)。仓库：${JSON.stringify({name:r.full_name,description:r.description,language:r.language,stars:r.stargazers_count,url:r.html_url})}`;
 const response=await fetchJson(`${(process.env.LLM_BASE_URL||'https://api.openai.com/v1').replace(/\/$/,'')}/chat/completions`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${key}`},body:JSON.stringify({model,messages:[{role:'user',content:prompt}],temperature:0.2,response_format:{type:'json_object'}})});
 const raw=response.choices?.[0]?.message?.content;if(!raw)throw Error('Empty model output');return JSON.parse(raw);
}
const analyzed:any[]=[];
for(const r of repos.slice(0,Number(process.env.MAX_ANALYSES||10))){try{const a=await analyze(r);if(a){db.prepare('INSERT OR REPLACE INTO analyses(full_name,day,report_json) VALUES(?,?,?)').run(r.full_name,day,JSON.stringify(a));analyzed.push({repo:r,analysis:a})}}catch(e){console.error('Analysis failed:',r.full_name,e)}}
const report=[`# OpenScout 日报 ${day}`,'','> 注意：这是基于仓库元数据的初筛；中文供给、部署难度、商业需求均未验证。','',`采集 ${repos.length} 个候选，AI 分析 ${analyzed.length} 个。`,'','## 候选仓库',...repos.map((r,i)=>`${i+1}. [${r.full_name}](${r.html_url}) — ⭐ ${r.stargazers_count} — ${String(r.description||'').replace(/\n/g,' ').slice(0,180)}`),'','## AI 初筛',...analyzed.flatMap(({repo,analysis})=>[`### ${repo.full_name}`,'```json',JSON.stringify(analysis,null,2),'```'])].join('\n');
const file=join(dataDir,`report-${day}.md`);writeFileSync(file,report);console.log(JSON.stringify({day,candidates:repos.length,analyzed:analyzed.length,report:file}));

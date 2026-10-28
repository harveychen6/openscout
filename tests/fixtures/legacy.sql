CREATE TABLE repositories(full_name TEXT PRIMARY KEY,description TEXT,html_url TEXT,language TEXT,stars INTEGER,updated_at TEXT,last_seen TEXT);
CREATE TABLE snapshots(full_name TEXT,day TEXT,stars INTEGER,PRIMARY KEY(full_name,day));
CREATE TABLE analyses(full_name TEXT,day TEXT,report_json TEXT,PRIMARY KEY(full_name,day));
INSERT INTO repositories VALUES('old/tool','原始工具','https://github.com/old/tool','Go',120,'2026-01-02','2026-01-02');
INSERT INTO repositories VALUES('old/agent','原始代理','https://github.com/old/agent','Python',200,'2026-01-02','2026-01-02');
INSERT INTO snapshots VALUES('old/tool','2026-01-01',100),('old/tool','2026-01-02',120),('old/agent','2026-01-01',180),('old/agent','2026-01-02',200);
INSERT INTO analyses VALUES('old/tool','2026-01-01','{"summary":"旧分析一","confidence":0.4}'),('old/agent','2026-01-02','{"summary":"旧分析二","users":["开发者"]}');

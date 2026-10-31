# 发布传输优化 Implementation Plan

Goal: 有界并行、可观察且可恢复地上传已测试发布包，不影响正在运行的部署。

Architecture: scripts/upload_release.py 负责本地校验/拆分/调度，内嵌 Python 接收端负责远端块校验及组合。原 deploy.py 继续负责安装。

Tech Stack: Python 3.9+ 标准库、OpenSSH、现有 Actions。

## Tasks

- [ ] 先编写并运行失败的 unittest：真实文件及接收器验证成功/损坏/续传/失败边界。
- [ ] 实现 upload_release.py：4 MiB 块、4 worker、3 次尝试、15 秒进度、600 秒单块与 3600 秒总期限。
- [ ] 接入 workflow：checkout 当前提交、上传器受控构造暂存路径，上传成功才执行原安装；job 90 分钟。
- [ ] CI 增加上传器单元测试和临时本地 SSH 的真实集成测试，不使用生产凭据。
- [ ] 运行新增测试、typecheck 和原应用测试，审查差异；提交独立分支并创建 PR，查看 CI。
- [ ] 更新运维说明，记录无法保证突破线路总带宽的限制；不合并、不部署。

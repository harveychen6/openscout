# Docker 镜像标识兼容性修复

背景：2026-11-01 首次分块发布已完整传输并校验 120,062,289 字节，耗时约 40 分钟。安装预检因镜像标识不匹配退出；生产旧应用仍 healthy、timer active。

证据：发布包记录 config digest d639af…；服务器 Docker 29.9.2/containerd 返回 manifest digest 413ffb…；已在本机验证实际归档中 413ffb… 的内容哈希，以及其 config.digest 确实是 d639af…。因此为脚本兼容性问题，不是上传损坏。

设计：保持严格内容校验，从已验证归档建立 config→manifest→index 的身份关系，允许不同 Docker inspect 表现，同时把成功记录规范化为 config digest。应用健康检查、同版本跳过及回滚适配不同标识形式；不更改业务数据库、端口、调度、备份或恢复策略。

验证：先建立失败的身份回归测试；覆盖 config/manifest/index 组合、错误摘要、对象哈希损坏、错误平台、多镜像；部署单元覆盖新标识的完整切换和幂等及回滚引用变化。原有完整 CI 保留，新增真实 Docker 29/containerd 隔离集成。全部成功前不合并、不部署。

范围：本修复不改变传输路线、不叠加镜像瘦身。直接 HTTPS 采样约 11–15 KB/s，没有证明比单连接 SSH 更快；网络优化另行评估。

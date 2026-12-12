# Octop 工作台：从 SQLite 切到 PostgreSQL

工作台 0.9.1 支持显式选择 PostgreSQL。SQLite 仍是默认；不会改 Octop 账号库、不双写、不删除原库。此流程验证于 PostgreSQL 17，建议先做单实例停机演练，不作为多实例或生产容量的验收。

## 先准备

- 保留原 `OCTOP_HOME` 和账号库。项目的管理员和成员按原 Octop 用户 ID 存储，**不要重新初始化账号库，也不要配另一套账号库**。
- 准备空白 UTF-8 PostgreSQL 数据库，建议工作台用独立数据库与非超级用户。应用角色需能创建并使用自己的 `octop_project_workbench` schema。不要多个独立 Octop 站共用这一个工作台库。使用直连，远程连接使用证书校验；用部署环境的密钥配置存放完整连接 URL，不要把密码写进命令行或 Git。
- 新站没有 SQLite 文件时，可直接设置 `OCTOP_WORKBENCH_DATABASE_URL` 再启动。已有 SQLite 必须迁移，不能只切环境变量。设为空或设错不会静默回退到 SQLite。

## 迁移旧库

1. 用当前扩展和原 SQLite 正常启动一次，确保数据库结构已升级。暂停用户写入，让正在执行的任务结束，已经排队的任务跑完或取消；停止全部 Octop 进程和工作台写入方。迁移工具会再次检查队列并在迁移期间锁住 SQLite 写入，但不能代替停机。用以下命令创建一份快照并保留原路径。也一并备份账号库和 Octop 配置。
2. 在运行 Octop 的同一 Python 环境，从同一份源库执行试迁再正式迁移。设置的 `OCTOP_WORKBENCH_DATABASE_URL` 只供这两条迁移命令使用，先不要重启服务。

```sh
WB_HOME="${OCTOP_HOME:-$HOME/.octop}"
python -m octop_project_workbench.backup create --home "$WB_HOME" --output "$HOME/workbench-pre-pg.sqlite3"
python -m octop_project_workbench.backup check "$HOME/workbench-pre-pg.sqlite3" --require-idle

# 通过部署环境注入 OCTOP_WORKBENCH_DATABASE_URL，再执行：
python -m octop_project_workbench.migrate_postgres \
  --sqlite "$WB_HOME/project-workbench/projects.sqlite3" --offline --dry-run
python -m octop_project_workbench.migrate_postgres \
  --sqlite "$WB_HOME/project-workbench/projects.sqlite3" --offline --apply
```

试迁会实际复制并核对，最后整个回滚。正式迁移在一个 PostgreSQL 事务中写入并核对：每张表行数、原顺序、每行摘要、每个文件的字节数与 SHA-256。输出的两份报告应仅 `dry_run` 不同。目标非空、源库仍有活动任务、格式不兼容或核对失败时停止，不覆盖目标历史或启用新库。保留原 SQLite 时，启动会核对它仍与迁移时一致；原库被误恢复写入后不会悄悄继续用 PostgreSQL。

3. 正式迁移成功后，只在启动配置增加 `OCTOP_WORKBENCH_DATABASE_URL`。保留原 Octop 账号配置和 `OCTOP_HOME`，启动一个实例。先用管理员、成员和非成员检查旧群聊链接、任务及执行历史、资料原版本、Chief 对话、Goal 原证据和项目隔离。在验证完成之前不要开放业务写入。已完成任务不会重新派发。

## 恢复与回退

- PostgreSQL 模式使用 `pg_dump`/ `pg_restore` 备份恢复工作台 schema；如果账号和工作台共用数据库，建议一次完整数据库备份。如果账号库在别处，停止写入后配套备份并验证同一批次的账号库、工作台库和 Octop 配置。原 SQLite 快照只包含切换前的数据。
- **还没有 PostgreSQL 新写入**时，停服务、撤掉工作台专用变量，用原账号库和未改的 SQLite 重启，即可回到迁移前。**已经有新写入**时，不要直接切回 SQLite；保留 PostgreSQL 并先核对新增内容，必要时用经验证的 PostgreSQL 备份恢复。这个版本没有反向迁移。

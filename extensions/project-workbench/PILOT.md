# Octop 项目工作台：小组试用与恢复演练

建议先用 **一个单实例、两个项目、三个测试账号** 跑一次。不接生产账号、真实客户材料、IM 网关或定时任务。模型可用本机 OpenAI 兼容服务，第一轮不需要购买模型额度。这个流程适用于从源码启动的 Octop 1.0.3b12 和工作台 0.9.2。

## 1. 创建独立试用环境

在没有生产环境变量和凭据的新终端中，从仓库根目录运行。下列 `mkdir` 如提示目录已存在，请停止初始化，改用一个新的目录；不要用 `--force`。

```sh
(
set -e
export OCTOP_HOME="$HOME/.octop-workbench-pilot"
mkdir -m 700 "$OCTOP_HOME"
unset OCTOP_DATABASE_URL
export OCTOP_DATABASE_DRIVER=sqlite
export OCTOP_DATABASE_SQLITE_PATH="$OCTOP_HOME/octop.db"

uv sync --locked
uv pip install --no-deps ./extensions/project-workbench
npm --prefix dashboard ci
npm --prefix dashboard run build:fast
uv run --no-sync octop init --admin-username pilot-admin
uv run --no-sync octop run --host 127.0.0.1 --port 18791
)
```

在 [Octop 首页](http://127.0.0.1:18791/) 登录。在管理端创建普通账号 `pilot-member` 和 `pilot-outsider`，并配置一个对试用成员可用的模型；不要将服务监听地址改成公网。在左侧「对话」下进入「群聊」或「Chief 对话」，原 [项目工作台](http://127.0.0.1:18791/workspace) 也可继续用。在不同浏览器配置或无痕窗口中登录，避免三个账号共用登录状态。

重启时沿用上面的 Octop home、SQLite 路径和端口，只执行启动命令，不重复初始化。需要试用工作台 PostgreSQL 时，先完成基本流程，再按[迁库手册](POSTGRES.md)演练；不用修改 Octop 账号库。

## 2. 跑一轮有交付物的协作

使用自造的 `brief.txt`：

```text
项目：内部培训试办
预计参加人数：8（虚构）
需要：一页议程、签到准备清单
限制：不得包含个人信息
```

| 操作 | 应看到的结果 |
| --- | --- |
| 管理员建「试用 A」，只添加 `pilot-member`；成员自行另建「试用 B」，不添加管理员 | 成员可进入 A 和 B；管理员不能读 B。外部账号打开 A 的链接也看不到项目内容。 |
| 管理员在 A 启用一位专家；成员在群里上传 `brief.txt`，选中该版本后 `@专家` 生成议程 | 任务状态和结果回到原讨论；看到的资料版本与派单时一致。 |
| 在原生「任务」归档 Markdown，由管理员在「资料与成果」验收；成员在 A 的新派单显式选择这份成果 | 成果可下载并追溯到原任务和执行；接力有明确来源；B 不能使用 A 的成果。 |
| 管理员手工保存两份 Chief 草稿并建分阶段 Goal，如「议程草案」和「签到准备」。两阶段都要求归档和验收 | 保存不派单；启动只发第一阶段；当前阶段的成果通过后才可人工推进。第二阶段按自己的草稿取资料，不会自动接收第一阶段成果。 |
| 服务重启后重新登录，打开 A 的讨论、归档成果及 Goal | 原讨论、有权限的文件下载和阶段验收留存；外部账号仍不可见。 |

试用记录只需写：版本、每项是否通过、卡住的步骤、脱敏截图或日志；不要附数据库、令牌或真实资料。阶段推进、外部账号隔离或恢复下载任一未通过，都先排查，不扩大试用。

## 3. 备份并在另一套目录演练恢复

试用服务运行时，可另开终端，在同一个源码目录执行。选择你自己可读写、支持硬链接的本地私有目录；备份不加密，也不上传。输出文件必须不存在。Windows 原生环境未验收。若目录已存在，先确认只有受信任的管理员有访问权。

```sh
mkdir -p -m 700 "$HOME/octop-workbench-backups"
backup_dir="$(mktemp -d "$HOME/octop-workbench-backups/trial.XXXXXXXX")"
snapshot="${backup_dir:?无法创建备份目录}/workbench.sqlite3"
uv run --no-sync python -m octop_project_workbench.backup create \
  --home "$HOME/.octop-workbench-pilot" --output "$snapshot"
uv run --no-sync python -m octop_project_workbench.backup check "$snapshot" --require-idle
```

备份命令可以在 Octop 运行时执行，包含已提交的 WAL 数据；校验失败不会发布备份，重复路径不会覆盖。校验输出包含排队或运行中的执行条数。恢复演练前请暂停派单、等队列清空，再拍一份通过 `--require-idle` 的快照；否则旧排队任务可能在启动后再次执行。

- 工作台快照只包括项目、群聊、文件、任务和验收。**不包含 Octop 账号、配置、凭据或核心数据库**。项目权限关联 Octop 用户 ID，不能靠在新实例里注册同名用户恢复。需要同时保存配套的 Octop 账号库；试用可在源实例停机后复制合成账号库。生产 PostgreSQL 的账号库需用对应的备份方式，本流程未验证。
- 在新的、还没有启动的恢复目录中，使用同一版本的 Octop 和扩展、恢复配套账号库，将已校验快照复制为 `project-workbench/projects.sqlite3`，目录权限 `0700`、文件 `0600`。不得复制到正在运行的实例，也不能把旧 `-wal` 或 `-shm` 与快照混用。
- 启动恢复实例时，将 `OCTOP_HOME` 和 `OCTOP_DATABASE_SQLITE_PATH` 都改指向恢复目录里的对应位置，使用独立端口和本地模型，不接入生产网关或定时任务。用原试用账号重验一条讨论、一个已验收成果的下载和 Goal 记录，再用外部账号复验不可见。快照之后新发的消息不应出现在恢复实例中。
- 只在恢复演练通过后才考虑线上回退。回退要停服务、保留当前整份目录，再使用升级前与目标版本配套的备份；不要把旧插件直接指向新数据库。

需要自动复验时，见 [README 的复验命令](README.md#复验)。小组试用先保留单实例和小量文本资料。试用稳定后，再决定是优先加待验收提醒，还是做可复用的项目模板。

# Octop 项目工作台

这是通过 `octop.extensions` 加载的独立 Python 扩展，无需改动 Octop 核心或控制台。登录 Octop 后打开同源的 `/workspace`。

## 安装与升级

在运行 Octop 的同一个 Python 环境中，从仓库根目录执行：

```sh
python -m pip install --upgrade ./extensions/project-workbench
```

扩展依赖当前 Fork 的 Octop `1.0.3b12`。从源码运行时先安装仓库根包，然后安装扩展并重启 Octop。扩展在服务启动时做增量迁移。0.1.0 的项目及创建者、0.2.0 的任务与结果都保留；已排队任务继续，迁移时正在执行的旧任务标为中断。升级后不要用旧版扩展打开同一份正在运行的工作台数据库；回退请还原升级前备份。

工作台使用 `$OCTOP_HOME/project-workbench/projects.sqlite3`（默认根目录 `~/.octop`），即使 Octop 自己使用 PostgreSQL 也是如此。建议只在有持久可写卷的单实例中部署。升级前使用 SQLite 在线备份，或停机后备份该目录；不要在服务运行时只复制主文件而漏掉 WAL。

## 使用

1. 创建项目，创建人即项目管理员。打开「项目管理」，以**完整用户名**添加已有的、启用的 Octop 账号。成员看到所加入的项目；Octop 全局管理员不会自动成为其他人项目的成员。
2. 成员都可在「项目群聊」发起讨论和回复。项目外用户即使拿到链接，页面也不展示内容，接口返回 404。项目管理员可维护一份项目共享文字资料。
3. 项目管理员从 Octop 自带专家目录启用专家。成员点击 `@专家` 按钮，或在群消息/回复开头输入 `@专家ID 任务说明`。每条消息最多派一个任务；未启用的专家不接单。
4. 从「项目任务」或原消息上的「查看任务」打开任务详情。任务固定关联原消息；每次执行独立记录发起人、提交／开始／结束时间、状态和结果。项目成员可查看；派单人和项目管理员可取消排队、手动重试失败或中断的执行。重试继续使用原派单人的模型权限及额度。
5. 正常关闭服务时，中断的执行标记为「已中断」。异常退出时，执行租约到期后才标记中断；不会自动重新调用模型。排队任务在服务重启后继续。当前不支持取消已经开始的执行。

### API 发送和重试

- 工作台在发讨论或回复时携带 `request_id`；未收到回执时，原页面上重发同一条复用该 ID。后端按项目、派单人和请求 ID 去重；同 ID 更改正文、讨论串、已选文件或交付要求返回 409。旧版客户端不传 ID 仍可用，但不享受去重。
- 任务详情与重试、取消接口位于 `/api/project-workbench/projects/:project_id/tasks/:task_id` 下。重试接受当前失败或中断记录的 `run_id`；并发重试同一次执行只创建一个后续记录。

### 项目文件、成果和验收

项目成员可上传文件、追加版本及下载，原版本不会被覆盖。文件和成果随工作台 SQLite 一起备份。单个文件上限 2 MiB，每个项目文件与成果合计上限 64 MiB 或 500 个版本，以先达到的为准。此版本不提供删除或替换旧版本的操作。

1. 发消息或回复时，在开头明确点名专家，并在「资料和交付格式」里选择最多 3 个版本。只有 UTF-8 的 `.txt`、`.md`、`.csv`、`.json`、`.log` 可被模型读取，每版本只读取前 3,500 字符；其他格式只供下载。手动重试仍用同一文件版本。
2. 任务成功后，在某次执行记录中点「归档成果」。默认归档为 Markdown，也可在派单时明确要求 CSV 及表头。归档保留原讨论、源消息和执行记录。同一执行只归档一次。
3. 系统检查文件有内容，CSV 还检查有效表头、必要列和行列一致性。管理员可确认通过或退回；自动检查未通过的成果不能确认通过。退回不会自动重新执行，成员可根据备注新发派单。

文件和成果下载均需要有效的项目成员身份，不使用公开链接。浏览器以附件下载，不自动展示或执行文件内容。

### 专家和资料的边界

派单使用 Octop 内置专家模板的人设以及本实例配置的模型。模型只收到当前项目共享文字资料、当前讨论串最近最多 12 条在先消息及已完成的答复、当前任务说明，以及派单人显式选中的文件版本摘录。不会进入任何人的私人专家会话，不读取其他项目、文件、知识库或记忆，也不启用工具、MCP 或外部执行。当前不解析 PDF、Office 或图片，不接专家市场模板或私人专家实例。配置外部模型时，以上项目上下文会发送给该模型服务；部署方应按自身数据规则配置模型。

## 复验

先在已安装 Octop 的开发环境安装扩展：

```sh
uv sync --locked
uv pip install --no-deps ./extensions/project-workbench
uv run --no-sync pytest -q extensions/project-workbench/tests
```

浏览器验收还需要可用的 Chromium 和已构建的 Octop 控制台：

```sh
npm --prefix dashboard ci
npm --prefix dashboard run build:fast
uv run --no-sync playwright install chromium --only-shell
WORKBENCH_BROWSER=1 uv run --no-sync pytest -q extensions/project-workbench/tests
```

也可用 `CHROMIUM_EXECUTABLE=/path/to/chromium` 指定已有 Chromium。验收启动真实 Octop 进程和临时数据库，使用本地 OpenAI 兼容测试服务捕获派单输入，不需要外部模型账号。默认测试不调用真实模型，真实本地模型可用下面的命令单独验收。现有生产数据和多实例部署不在本轮验收范围内。

### 使用真实本地模型复验

启动一个只监听本机的 OpenAI 兼容推理服务。例如，用 llama.cpp 加载 Qwen2.5-0.5B-Instruct GGUF，API 模型名设为 `workbench-qwen`。模型服务和 Octop 测试要在同一环境。执行：

```sh
WORKBENCH_REAL_MODEL_URL=http://127.0.0.1:18099/v1 \
WORKBENCH_REAL_MODEL_ID=workbench-qwen \
uv run --no-sync pytest -q extensions/project-workbench/tests -k real_model
```

这项测试只用临时 Octop、测试账号和自造项目资料，捕获两个实际推理请求，检查各自只带指定版本、不带新版本或其他项目资料，验证结果回到对应讨论串且重启后仍可读取。无需生产账号或 API Key。

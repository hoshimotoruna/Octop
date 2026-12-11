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

- 工作台在发讨论或回复时携带 `request_id`；未收到回执时，原页面上重发同一条复用该 ID。后端按项目、派单人和请求 ID 去重；同 ID 更改正文或讨论串返回 409。旧版客户端不传 ID 仍可用，但不享受去重。
- 任务详情与重试、取消接口位于 `/api/project-workbench/projects/:project_id/tasks/:task_id` 下。重试接受当前失败或中断记录的 `run_id`；并发重试同一次执行只创建一个后续记录。

### 专家和资料的边界

派单使用 Octop 内置专家模板的人设以及本实例配置的模型。模型只收到当前项目共享资料、当前讨论串最近最多 12 条在先消息及已完成的答复、当前任务说明。不会进入任何人的私人专家会话，不读取其他项目、文件、知识库或记忆，也不启用工具、MCP 或外部执行。当前没有文件附件、专家市场模板或已有私人专家实例支持。配置外部模型时，以上项目上下文会发送给该模型服务；部署方应按自身数据规则配置模型。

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

这项测试只用临时 Octop、测试账号和自造项目资料，捕获两个实际推理请求，检查各自只携带本项目资料，验证模型结果回到对应讨论串且重启后仍可读取。无需生产账号或 API Key。

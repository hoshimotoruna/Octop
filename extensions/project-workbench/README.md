# Octop 项目工作台

这是通过 `octop.extensions` 加载的独立 Python 扩展，无需改动 Octop 核心或控制台。登录 Octop 后打开同源的 `/workspace`。

## 安装与升级

在运行 Octop 的同一个 Python 环境中，从仓库根目录执行：

```sh
python -m pip install --upgrade ./extensions/project-workbench
```

扩展依赖当前 Fork 的 Octop `1.0.3b12`。从源码运行时先安装仓库根包，然后安装扩展并重启 Octop。扩展会在服务启动时添加协作相关数据表，不会覆盖 0.1.0 的项目或创建者。

工作台使用 `$OCTOP_HOME/project-workbench/projects.sqlite3`（默认根目录 `~/.octop`），即使 Octop 自己使用 PostgreSQL 也是如此。建议只在有持久可写卷的单实例中部署。升级前使用 SQLite 在线备份，或停机后备份该目录；不要在服务运行时只复制主文件而漏掉 WAL。

## 使用

1. 创建项目，创建人即项目管理员。打开「项目管理」，以**完整用户名**添加已有的、启用的 Octop 账号。成员看到所加入的项目；Octop 全局管理员不会自动成为其他人项目的成员。
2. 成员都可在「项目群聊」发起讨论和回复。项目外用户即使拿到链接，页面也不展示内容，接口返回 404。项目管理员可维护一份项目共享文字资料。
3. 项目管理员从 Octop 自带专家目录启用专家。成员点击 `@专家` 按钮，或在群消息/回复开头输入 `@专家ID 任务说明`。每条消息最多派一个任务；未启用的专家不接单。
4. 状态（待执行、执行中、已完成、失败）和结果显示在触发派单的消息下。请求使用派单人的模型权限及额度。服务重启时，排队任务继续；中断的任务标记失败，不自动再发一次模型请求。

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

也可用 `CHROMIUM_EXECUTABLE=/path/to/chromium` 指定已有 Chromium。验收启动真实 Octop 进程和临时数据库，使用本地 OpenAI 兼容测试服务捕获派单输入，不需要外部模型账号。生产模型、现有生产数据及多实例部署未包含在这轮验证。

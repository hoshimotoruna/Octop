# Octop 项目工作台

这是项目协作扩展的第一批代码。已提供项目创建、列表和按创建者隔离的数据访问。项目成员、群聊、Agent 派单和成果区属于后续阶段。

## 安装

在运行 Octop 的同一个 Python 环境中，从仓库根目录执行：

```sh
python -m pip install ./extensions/project-workbench
```

依赖版本固定在当前 Fork 的 Octop 版本 `1.0.3b12`。如果使用源码运行 Octop，先在同一个环境安装仓库根包。重启 Octop，正常登录，再打开同一站点下的 `/workspace`。

项目数据保存在 `$OCTOP_HOME/project-workbench/projects.sqlite3`，默认根目录为 `~/.octop`。备份时请包含该数据库。

## 验证

用账号 A 创建项目并刷新页面，项目应继续显示。用账号 B 打开工作台，列表中应没有 A 的项目。未认证请求访问 `/api/project-workbench/projects` 应返回认证错误。

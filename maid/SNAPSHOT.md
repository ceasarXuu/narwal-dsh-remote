# Maid Host vendored 快照

- 来源：`ceasarxuu/dsh-maid` 的 `host/*.js` 工作树，基准 commit `c177da0f37c3c6b4c75db6df869db2617b9843f1`（2026-12-05 取得）。没有复制上游入口、UI 或 `node_modules`。
- Narwal 集成适配：新增内部 `host/start.js`；`routes.js` 使用注入的当前发行版本；`tools.js`、`chrome.js` 从稳定包根注入依赖；`tools.js`、`chrome.js`、`store.js` 补充停止时的清理与排空。
- 检查版本、自动检查开关和发布来源都由 Narwal 统一管理。Maid 不再启动独立的版本检查服务，其旧版本端点仅只读兼容。历史 `maid/` 文件不迁移或覆盖。

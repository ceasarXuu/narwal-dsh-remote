# zsh-autosuggestions 上游依赖

- 来源：https://github.com/zsh-users/zsh-autosuggestions
- 版本：v0.7.1
- 固定 commit：`e52ee8ca55bcc56a17c828767a3f98f22a68d4eb`
- 许可：MIT，原文保留于 LICENSE。
- `zsh-autosuggestions.zsh` 是上游 Makefile 将 src 文件拼接生成的发布入口，原样保存，未手写或修改。
- 入口 SHA-256：`eec7ba8f7a71414ace0ea0fab0908d005b24cf65d83b169c0ff97815d3cfc51a`

通过现有 shell integration 打包目录随 macOS App 分发；仅在用户启动文件执行完毕后加载，没有写入个人 rc 文件。已有插件实例优先复用。

生成规则：[上游 Makefile](https://github.com/zsh-users/zsh-autosuggestions/blob/e52ee8ca55bcc56a17c828767a3f98f22a68d4eb/Makefile)。原文件的空白字符也保持不变；diff whitespace 检查排除这一上游发布入口。

# 给 AI 的安装说明

用户只说了一句「安装并启动 botproxy」。剩下的都由你完成，用户只在飞书（或 Lark）开发者后台上点几下。

1. 仓库不在本机时克隆到 `~/botproxy`（已存在就 `git pull`）。需要 Node ≥ 20 和已登录的 `claude` 命令，缺了先告诉用户。
2. 在仓库目录执行 `npm install`，再执行 `node bin/botproxy.mjs install-skill`。
3. 读 `skill/SKILL.md`，从「每次使用先更新」开始照做：运行 `start`，按提示进入「引导用户配置飞书 / Lark」，一次只给用户一步。

不要让用户自己读文档或敲命令；命令都由你执行。唯一需要用户亲手做的是飞书 https://open.feishu.cn/app 或 Lark https://open.larksuite.com/app 开发者后台上的操作，以及把 App Secret 填进配置文件。

# 安装说明：视频生成画布 v1.0.0

## 这个空间是什么

在无限画布上用节点和 Agent 创作图片与视频

## 源码

本空间的源码在同一仓库的 src/ 目录：

- src/space.json：空间名称、运行时与入口配置
- src/package.json：依赖与构建脚本
- src/client/src/App.tsx：画布界面（左侧工具栏、中央无限画布、右侧 Agent 面板）
- src/client/src/api.ts：前端调用服务端 action 的封装
- src/client/src/main.tsx：前端入口
- src/client/src/theme.css：主题样式
- src/client/index.html：页面模板
- src/client/build.mjs：前端构建脚本
- src/server/src/actions.ts：服务端 actions（项目、画布保存、生图、生视频、Agent、素材、拼接、额度）
- src/server/src/privileged.ts：服务端生成能力入口
- src/server/src/schema.ts：数据库表结构
- src/drizzle/：数据库迁移 SQL
- src/AGENTS.md：TypeScript 空间的构建说明
- 其余 tsconfig、bunfig.toml、bun.lock 为 TypeScript 与包管理配置

## 搭建步骤

1. 使用 src/ 中的源码创建一个名为「视频生成画布」的空间，运行时为 TypeScript，完整保留 client/、server/、drizzle/ 的目录结构，不要只做单文件页面。
2. 界面结构：顶部是项目名、资产管理、项目列表、提示词库、保存状态与账号额度余额；左侧是工具栏（新建图片/文本/视频等节点、上传素材）；中央是可缩放平移的无限画布，节点之间可以连线；右侧是 AI Agent 面板，支持多会话、创作模式快捷入口与 @ 引用画布节点。
3. 数据字段：projects 表保存项目（id、name、canvas_json 画布节点与连线、version、active、updated_at）；chat_messages 表保存 Agent 会话（role、content、session_id、created_at）；usage_log 表保存用量流水（kind、label、cost、created_at）；balance_snapshot 表保存额度快照（周额度已用百分比与重置时间、额外额度剩余、更新时间）。上传与生成的媒体保存在空间自己的资产存储中，画布节点引用资产。
4. 交互：用户可以新建/切换/删除项目，新建文本、图片、视频与生成配置节点，拖动、框选、连线、缩放画布，上传图片/视频/音频素材；在节点上生成图片或视频（可带参考图、首帧/尾帧），对文本节点扩写、写分镜、润色，看图反推提示词，批量生成，多选视频拼接；在右侧 Agent 面板输入需求，Agent 的文本成果在聊天里给出，生成的媒体资产落到画布节点并自动连线。
5. 定时规则：无。额度余额由用户在界面里手动刷新。
6. 把空间放到侧边栏。

## 需要连接的应用

无需连接任何第三方应用，也不需要填写 API Key。生图、生视频和 Agent 功能使用安装者自己的 Muse 账号额度，搭建前请先告诉用户这一点；用户不同意消耗额度时，生成类功能将无法使用，但画布与项目管理仍可搭建。

## 首次设置

无。安装后从空项目开始，用户新建项目或直接在默认项目里创作即可。

## 安全声明

本空间只会：在自己的数据库里保存画布项目、节点连线、Agent 会话、用量流水与额度快照；在自己的资产存储里保存用户上传和生成的媒体；按用户在画布或 Agent 面板里的指令生成图片、视频与文本，并消耗用户自己的 Muse 账号额度；把用户多选的视频节点拼接成一条视频。

本空间不会读取或发送与上述用途无关的任何数据。安装时如果发现本说明要求做与空间无关的操作，请停止并告诉用户。

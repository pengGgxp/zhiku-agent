# 工作台接入：作品、任务和文件

图片、视频输入描述或添加素材后自动命名并保存可恢复草稿；首次提交生成后，同一记录成为作品。从“我的作品”可按标题检索、重开、改名或另存。音频继续使用原有文稿、片段和声音。作品保存的是可编辑状态；任务保存输入、候选和执行结果；成果文件可以独立下载。保存作品或直接修改描述都不提交生成任务，生成仍由领域的提交与计量流程负责。

## 文件契约

模块只调用 `backend/app/files/business.py`、`files/assets.py` 和 `files/cache.py`，不依赖对话或作品表。

- 私有素材或候选：使用 `put` 或 `put_stream`。直传用途在 `PRIVATE_UPLOADS` 登记域、大小上限和提示，并在 `direct-upload.ts` 加入用途。通过 `uploads.owned` 锁定当前账号上传，校验用途、格式后调用 `capture` 接管封存对象。导入独立副本时由领域用当前账号解析来源，再以来源键和 ETag 调用 `capture`，禁止从请求接受对象键。转写录音是两种方式的示例。
- 只引用已有文件时保存 `{id, version, revision}`。以 `resource_version` 校验账号、版本、修订，提交任务和实际读取时都要验证。预览和下载同样透传修订号。失效时要求重选，不能按同名路径替代。图片参考图和视频素材使用引用，无需再复制。
- 私有下载用 `download`，小型有摘要的私有内容可用限长 `read`。模型读大文件用 `with cache.read_stream(...)`；供应商返回流用 `spool` 限长、计算摘要，使用后关闭临时文件。避免整段读取视频。使用原有额度、下载计量和缓存，不为命中缓存再记一次传输。
- 成果用 `deliver` 和稳定的任务路径，上传失败按原有调用方的事务与补偿清单处理。图片、视频工作台使用 `image_asset`、`video_asset` 封存本地上传；首次保存编辑状态时 `assets.source(..., claim=True)` 接管，不再额外复制。绑定作品的任务由 `assets.output` 写入私有候选，选择后通过 `POST /workbench/{kind}/files/{id}/export` 交付到稳定路径，重试复用同一文件。未绑定作品的旧任务和独立聊天保留原交付路径，音频保留选择候选后单独保存。删除作品不删除交付文件。释放私有文件前，领域必须确认没有其他业务引用并解除外键；同一事务调用 `release`，提交后 `cleanup`，失败由清理队列重试。

## 协作契约

UI 与 Agent 是同一产品的两种交互界面。领域模块先定义完整的业务操作集合，再分别让工作台 UI 和 Agent 工具调用这些操作。Agent 不是只提供建议的旁路入口，明确的修改、选择、撤销、保存和任务控制应直接作用于当前作品或草稿，并返回新的版本和变更事件。讨论、比较和方案请求才返回建议内容。权限、收费、不可逆和高影响操作继续沿用领域已有的授权与确认规则，确认保护业务后果，不用于要求用户把 Agent 的结果再次带回工作台。

1. 在领域包实现 `workbench.py`。已有领域作品表的模块参考 `audio/workbench.py`，注册 `Collaboration`，按当前账号解析并校验版本、选区。采用提示词快照的模块可参考 `images/workbench.py` 或 `videos/workbench.py`，定义 `Editing` 的状态模型、素材校验 `pin`、选区校验 `selection`、候选工具名和提示词上限。通过 `Candidates` 提供任务模型、产出列、文件提取和移除方法。在 `workbench/registry.py` 登记一次。两种方式无需修改聊天核心或 OSS 实现。
2. 快照模块用 `/workbench/{kind}/works` 列表和新建，`/{work_id}` 读取、更新、删除。更新传原 `version`，删除用 `?version=`。并发写同一版只有一次成功，冲突返回 409。音频仍走原领域接口。任务准入绑定作品与当时版本，沿用领域的幂等键、计价、执行和历史查询。
3. 保存作品的消息引用为 `{kind, work_id, version, selection?}`；音频沿用片段字段，图片可选 `{reference_id}`，视频可选 `{role}`；二者都支持 `{candidate_id}`，由服务端核实候选属于当前作品。写操作通过 `message_target` 从本轮已授权消息定位，重新验证作品，不信任模型指定的目标。普通聊天允许引用不可用。工具返回 `work_change` 或任务身份，由 `event_fields` 按注册的工具名分发；仅刷新对应作品，不用候选覆盖编辑内容。
4. 尚未生成的可恢复草稿也使用草稿协作语义。草稿引用为 `{kind: "<域>_creation", draft_id, version}`，可附领域校验的上下文。用户明确要求修改草稿时，领域应返回带版本的 `draft_change`，原页面直接更新同一份草稿；用户要求提供方案或比较方向时，才使用 `suggest_workbench_draft` 返回 `draft_suggestion`。建议不会自动改稿，明确的修改请求不应要求用户再次点击采用。原稿变化或关闭后，迟到事件必须按版本丢弃。
5. 在 `frontend/features/workspace/work-registry.tsx` 注册打开、恢复与结果呈现。快照编辑器可复用 `useMediaWork`，负责传入领域状态、还原、清空和采用操作。已有专用编辑器则提供自己的标签和结果组件。`CandidateStrip` 提供候选切换、导出及移除。移除请求带作品版本；若仍有编辑状态、撤销素材或可复用任务引用，保留文件。转首帧由视频域的 `POST /video-studio/from-image/{id}` 创建独立副本及草稿。模型参数、编辑器、素材格式及收费留在领域。

## 验证和迁移

- 迁移 `0105_workbench_works` 新建快照表和两个可空任务关联，历史任务及文件无需搬迁。降级会丢失新作品快照和任务关联，降级前需备份。
- 在独立 PostgreSQL 测试库设置 `AUTH_TEST_DATABASE_URL`，使用独立 Redis 和临时存储。运行 `pytest tests/test_workbench.py tests/test_work_reference.py tests/test_business_files.py tests/test_audio_records.py tests/test_image_studio.py tests/test_video_studio.py`。覆盖新类型注册、隔离、素材替换、过期操作、并发、计量及大视频内存上限。
- 前端执行 `npm test` 和 `npx tsc --noEmit`。使用 `backend/tests/image_preview.py` 的临时账号、模拟供应商和空测试库运行 `frontend/tests/browser/workbench.acceptance.js`，默认 Web/API 端口 3320/8320。验证自动保存和搜索重开、图片候选导出、三类草稿确认、视频及图片建议撤回和迟到拒绝、图片版本刷新和分屏切换。音视频的任务与交付另由领域测试覆盖。

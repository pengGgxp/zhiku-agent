# 工作台接入：作品、任务和文件

用户在生成前即可保存图片或视频作品，从“我的作品”打开、修改或另存。音频继续使用原有文稿、片段和声音。作品保存的是可编辑状态；任务保存输入、候选和执行结果；成果文件可以独立下载。保存作品和采用建议都不提交生成任务。

## 文件契约

模块只调用 `backend/app/files/business.py` 和 `files/cache.py`，不依赖对话或作品表。

- 私有素材或候选：使用 `put` 或 `put_stream`。直传用途在 `PRIVATE_UPLOADS` 登记域、大小上限和提示，并在 `direct-upload.ts` 加入用途。通过 `uploads.owned` 锁定当前账号上传，校验用途、格式后调用 `capture` 接管封存对象。导入独立副本时由领域用当前账号解析来源，再以来源键和 ETag 调用 `capture`，禁止从请求接受对象键。转写录音是两种方式的示例。
- 只引用已有文件时保存 `{id, version, revision}`。以 `resource_version` 校验账号、版本、修订，提交任务和实际读取时都要验证。预览和下载同样透传修订号。失效时要求重选，不能按同名路径替代。图片参考图和视频素材使用引用，无需再复制。
- 私有下载用 `download`，小型有摘要的私有内容可用限长 `read`。模型读大文件用 `with cache.read_stream(...)`；供应商返回流用 `spool` 限长、计算摘要，使用后关闭临时文件。避免整段读取视频。使用原有额度、下载计量和缓存，不为命中缓存再记一次传输。
- 成果用 `deliver` 和稳定的任务路径，上传失败按原有调用方的事务与补偿清单处理。图片和视频保留生成后直接交付，并从任务关联同一成果；音频保留选择候选后单独保存。删除作品不删除交付文件。释放私有文件前，领域必须确认没有其他业务引用并解除外键；同一事务调用 `release`，提交后 `cleanup`，失败由清理队列重试。

## 协作契约

1. 在领域包实现 `workbench.py`。已有领域作品表的模块参考 `audio/workbench.py`，注册 `Collaboration`，按当前账号解析并校验版本、选区。采用提示词快照的模块可参考 `images/workbench.py` 或 `videos/workbench.py`，定义 `Editing` 的状态模型、素材校验 `pin`、选区校验 `selection`、候选工具名和提示词上限。在 `workbench/registry.py` 登记一次。两种方式无需修改聊天核心或 OSS 实现。
2. 快照模块用 `/workbench/{kind}/works` 列表和新建，`/{work_id}` 读取、更新、删除。更新传原 `version`，删除用 `?version=`。并发写同一版只有一次成功，冲突返回 409。音频仍走原领域接口。任务准入绑定作品与当时版本，沿用领域的幂等键、计价、执行和历史查询。
3. 保存作品的消息引用为 `{kind, work_id, version, selection?}`；音频沿用片段字段，图片可选 `{reference_id}`，视频可选 `{role}`。写操作通过 `message_target` 从本轮已授权消息定位，重新验证作品，不信任模型指定的目标。普通聊天允许引用不可用。工具返回 `work_change` 或任务身份，由 `event_fields` 按注册的工具名分发；仅刷新对应作品，不用候选覆盖编辑内容。
4. 未保存引用为 `{kind: "<域>_creation", draft_id, version}`，可附领域校验的上下文。`suggest_workbench_draft` 返回 `draft_suggestion`。`useDraftAssist` 按账号、域和草稿分发，原页面检查版本并去重。先“带回”，再由用户“采用建议”；原稿变化或关闭后不会自动套用。
5. 在 `frontend/features/workspace/work-registry.tsx` 注册打开、恢复与结果呈现。快照编辑器可复用 `useMediaWork`，负责传入领域状态、还原、清空和采用操作。已有专用编辑器则提供自己的标签和结果组件。模型参数、编辑器、素材格式及收费留在领域。

## 验证和迁移

- 迁移 `0105_workbench_works` 新建快照表和两个可空任务关联，历史任务及文件无需搬迁。降级会丢失新作品快照和任务关联，降级前需备份。
- 在独立 PostgreSQL 测试库设置 `AUTH_TEST_DATABASE_URL`，使用独立 Redis 和临时存储。运行 `pytest tests/test_workbench.py tests/test_work_reference.py tests/test_business_files.py tests/test_audio_records.py tests/test_image_studio.py tests/test_video_studio.py`。覆盖新类型注册、隔离、素材替换、过期操作、并发、计量及大视频内存上限。
- 前端执行 `npm test` 和 `npx tsc --noEmit`。使用 `backend/tests/image_preview.py` 的临时账号、模拟供应商和空测试库运行 `frontend/tests/browser/workbench.acceptance.js`，默认 Web/API 端口 3320/8320。验证生成前保存与重开、图片候选、三类草稿确认、图片版本刷新和分屏切换。音视频的任务与交付另由领域测试覆盖。

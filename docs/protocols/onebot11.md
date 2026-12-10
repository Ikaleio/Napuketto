# OneBot 11 协议

> Napuketto 的主协议适配器：HTTP / WS / 反向 WS / Webhook 四种接入形态，动作与事件按
> OneBot 11 约定翻译。源码入口 `packages/adapter/src/onebot11/`。

## 配置方式

```toml
[accounts.onebot11]
token = ""                    # 示例仅绑定本机回环，非回环监听须设置随机 token
messagePostFormat = "array"   # array | string（CQ 码）
heartbeatInterval = 3000      # meta 事件心跳；0 关闭
reportSelfMessage = false     # 是否上报机器人自身消息
groupUploadAsNotice = false   # 群文件是否额外转成 group_upload 通知

[[accounts.onebot11.httpServers]]
enabled = true
host = "127.0.0.1"
port = 3000

[[accounts.onebot11.wsServers]]
enabled = true
port = 3001
heartbeatInterval = 30000     # WS 探测心跳间隔（毫秒）
```

另有 `httpPostUrls`（正向上报，支持 `timeoutMs`）、`wsReverseUrls`（正向 WS 客户端，支持 `heartbeatInterval` 与 `rejectUnauthorized`）与 `[accounts.onebot11.media]`（`outboundPolicy`、`localMediaRoots`、`messageBudget`），全量字段见
`packages/adapter/src/onebot11/helper/config.ts` 与[配置指南](../guides/configuration.md#协议段)。OB11 始终装配；账号没写协议段时使用默认值
（传输数组为空，不监听端口）。

## 传输

| 方向 | 配置 | 用途 |
|---|---|---|
| 反向 HTTP | `httpServers[]` | 第三方 POST `{action, params, echo}` |
| 反向 WS | `wsServers[]` | 第三方 WS 连入，双向收发 |
| 正向 HTTP | `httpPostUrls[]` | 事件 POST 到第三方（Webhook） |
| 正向 WS | `wsReverseUrls[]` | 主动连第三方，带重连与心跳 |

- 鉴权：协议级 `token`，实例级可覆盖；接受 `Authorization: Bearer <token>`、裸
  `Authorization: <token>` 或 `?access_token=`。WS 鉴权失败在升级前返回 HTTP 401。
- 正向 WS 握手带 `X-Self-ID`、`x-client-role: Universal`、`User-Agent: OneBot/11`。
- Webhook 按地址独立串行 POST，`timeoutMs`（缺省 5 秒）包含排队。每个地址最多等待
  64 条，活跃与等待正文合计最多 32 MiB。拒收和投递失败只记 warn，不重试；
  关闭丢弃等待事件并取消在途请求。
- 账号级 `heartbeatInterval` 控制 meta 事件。WS 实例用自己的 `heartbeatInterval` 发
  探测 ping，等待匹配 pong 最长 `max(heartbeatInterval, 1000)` 毫秒，超时即断开。
- 反向 WS 已连接后断线，首次自动重连仍等 `reconnectDelayMs`，后续连续失败指数退避并
  加抖动，默认上限 30 秒且至少为 `reconnectDelayMs`。`maxReconnectAttempts` 仍限制重试
  次数，连通后重置。初次连不上时由适配器按原间隔后台重试。

## 请求与错误

```json
{ "action": "send_msg", "params": { "...": "..." }, "echo": "optional" }
```

- 成功：`{ retcode: 0, status: "ok", data, message: "" }`；WS 请求带 `echo` 时原样带回。
- 参数校验失败：HTTP 入口 400，WS 入口 1400；未知/缺失 action：404。
- 业务错误按 `KernelErrorCode` 映射：

| KernelErrorCode | retcode |
|---|---|
| `SEND_FAILED` | 100 |
| `PERMISSION_DENIED` | 101 |
| `NOT_FOUND` | 102 |
| `TIMEOUT` | 103 |
| `NOT_LOGIN` | 104 |
| `INVALID_PARAM` | 105 |
| `INVALID_STATE` | 106 |
| `UNKNOWN` | 999 |

## 能力速查

表头源码：`packages/adapter/src/onebot11/action/index.ts`。动作名含别名变体，参数 schema
以各动作文件为准。

| 域 | 代表动作 |
|---|---|
| 消息 | `send_msg`、`send_private_msg`、`send_group_msg`、`delete_msg`、`get_msg`、历史消息、已读、`get_image`、`get_record`、`fetch_ptt_text`、`set_msg_emoji_like` |
| 合并转发/在线状态 | `send_group_forward_msg`、`send_private_forward_msg`、`get_forward_msg`、`forward_group_single_msg`、`forward_friend_single_msg`、`set_online_status`、`set_diy_online_status` |
| 查询 | `get_login_info`、`get_group_info`、`get_group_list`、群成员查询、`get_friend_list` |
| 群管 | 踢/禁言/全员禁言/管理员/名片/群名/退群、精华设置与删除、`get_group_at_all_remain` |
| 好友 | 好友申请、备注、删除、分类列表、可疑申请读写 |
| 系统 | `get_status`、`get_version_info`、`clean_cache`、`can_send_image`、`can_send_record`、`get_robot_uin_range`、`download_file`、`bot_exit`、`set_restart` |
| 群通知 | `set_group_add_request`、`get_group_system_msg`、`get_group_shut_list` |
| 票据/资料 | `get_clientkey`、`get_cookies`、`set_self_longnick`、`set_qq_profile`、`set_qq_avatar`、`translate_en2zh`、`send_like` |
| 群文件 | 根目录/文件夹查询、系统信息、创建/删除/重命名/移动/转存 |
| 文件投递 | `upload_group_file`、`upload_private_file` |
| 空间/Web/陌生人 | `get_stranger_info`、`get_csrf_token`、`get_credentials`、群申请查询、`get_essence_msg_list`、`get_group_honor_info` |

`upload_group_file` 回查目标群目录后才返回群文件 ID。若传输完成但目录中未找到文件，动作返回失败。
`upload_private_file` 发送 `qfile.qq.com` 闪传分享卡片，返回闪传文件集 ID。
两个动作的 `file` 均接受本地路径、`file://` 与 `base64://`；`base64://` 解码前须提供 `name`，解码后不得超过 64 MiB。
私聊发送真正的文件消息用 `send_private_msg` 的 `file` 段（`data.file` 同其它媒体段，`data.name` 为显示名），
上传完成才返回 `message_id` 与 `message_seq`。`download_group_file` 接受 `group_id`、`file_id`、可选的 `folder_id`（默认根目录）
和 `max_size`（字节），返回 `file`（本地媒体导出路径）、`file_name`、`file_size`。
`get_file` 接受文件消息的 `message_id` 和可选 `max_size`，返回同样三个字段；私聊离线文件收到时不落盘，首次调用由 QQ 下载。

`_get_group_notice` 按发布时间倒序返回群公告，正文为解码后的纯文本。`_send_group_notice` 发送纯文本并返回
`notice_id`；`_del_group_notice` 按该 ID 删除。两者均需要群内相应权限。
`set_essence_msg` / `delete_essence_msg` 除 `message_id` 外也支持 `group_id` + `msg_seq`，可选 `msg_random`。

`group_poke` 接受 `group_id` 和 `user_id`，`friend_poke` 只需 `user_id`。
`send_poke` 有 `group_id` 时戳群成员，否则戳好友。ID 接受正整数或十进制数字字符串，成功返回 `data: {}`。

`get_forward_msg` 的 `messages` 同时包含每条记录的 `sender.nickname`、`sender.user_id` 和
`user_id`。QQ 未提供可辨认的发送者身份时，保留其占位号。内层转发随 `forward.data.content`
返回，无需再次调用；未提供 `resId` 时，`forward.data.id` 为仅供展示的内层消息 ID。
图片有 QQ 原图链接时带 `data.url`；NT 链接缺少 `rkey` 但有图片 MD5 时，返回按 MD5 寻址的 QQ 原图链接。
也可以用返回的 `data.file` 调用 `get_image` 下载原图。

## 事件

- **消息**：`group`（normal）/ `private`（friend / group 临时会话）；`sender.role` 由
  `GroupCache` 判定，缓存缺失惰性回填；`message` 格式由 `messagePostFormat` 决定，
  `raw_message` 恒为 CQ 码；默认不上报机器人自己的消息。
- **消息身份**：消息事件（包括启用上报的自身消息）、普通发送结果、`get_msg` 与历史记录携带 QQ 的数字 `message_seq`。序号只在同一会话内比较；`message_id` 仍是当前协议进程的操作句柄。
- **引用消息**：`reply.data.message_seq` 为被引用消息的 QQ 序号（`replayMsgSeq`，也可从匹配的原消息补齐）。`reply.data.id` 是可用于 `get_msg` 的消息句柄；无法读取原消息时若仍有序号，则只上报序号。
- **群历史**：不传 `message_seq` 时读取最新 `count` 条；指定序号时只读取该序号以前的消息，按从新到旧返回。需要时由 QQ 拉取缺失的消息。
- **文件**：入站 `file.data.file` 为文件名，`file.data.file_size` 为字节数（字符串）；内容用 `get_file` 按消息取。
- **图片**：入站 `image.data.file` 是已落盘原图路径或图片标识。用该值调用 `get_image` 可精确选择同一消息中的任意图片；本地缺失时尝试通过 QQ 下载原图，结果返回导出路径，不在响应中附加 base64。
- **通知**：`group_upload`、`group_increase` / `group_decrease`、`group_admin`、
  `group_ban`、`group_card`、`group_recall` / `friend_recall`、`friend_add`、`notify`（poke）、
  `offline_file`、`group_essence`（列表 diff 为唯一发射路径）。
- **管理员变更**：`group_admin` 来自群系统通知（type 8 = `set`，12 / 13 = `unset`，`user_id` 为角色变更的成员）
  与群灰条（BLOCK / UNBLOCK）。群通知列表会整屏重推，同一通知只上报一次，早于启动的旧通知不上报；
  两个来源对同群同成员同方向的上报在 60 秒内只发一次。
- **戳一戳**：群聊带 `group_id`，`user_id` 是发起者；私聊不带 `group_id`，`user_id` 是会话对端，`sender_id` 是发起者。两者的 `target_id` 都是被戳者，包括机器人自己发出的戳一戳。
- **请求**：群邀请/申请来自 `Group/onGroupNotifiesUpdated`；当前账号收到的私聊群邀请卡也会上报
  `request.group.invite`，与同一邀请的群通知去重。`set_group_add_request` 可用其 `flag` 同意或拒绝；
  对最近 100 条指定好友私聊中的邀请卡，也可用 `invite:<group_id>:<inviter_id>:<msgseq>` 应答。
  `msgseq` 是卡片链接中的邀请序号，不是私聊消息序号。群成员邀请他人、需要管理员审批时仍是
  `request.group.add`，不是对本账号的邀请。好友申请来自
  `Buddy/onBuddyReqChange`。群通知只推未处理项（`KUNHANDLE`）；好友申请只推**实时待处理**
  项——已读 / 已处理 / 自己发起 / 启动前历史积压（重连时的整批重放）都不上报，剩余项按
  `friendUid:reqTime` 去重（issue #122）。`comment` 取 `extWords`，缺省回退 `words`。
  未知形状只打校准日志。
- **收向过滤**：`Msg/onRecvMsg` 早于启动时刻（含 5s 容差）的消息视为历史积压丢弃，
  登录 / 重连时同步的离线消息不再当实时消息上报。
- **元事件**：启动广播一次 `lifecycle/enable`；`heartbeat` 按间隔广播，`0` 关闭。

未接线：`group_title` / `group_sign`（sysmsg 判别值缺样本）、`msg_emoji_like`（无推送回调）、
`onRecvOnlineFileMsg`（OB11 无对应通知，只打 raw 日志）。

## ID 映射

- `message_id`：协议侧 int32，由 `MessageUnique` 为每个 NT `msgId` 双向分配并记录 `Peer`，
  供 `delete_msg` / `get_msg` 反查；溢出复用已释放槽位。
- `user_id` = uin；`group_id` = 群号。接收方向 at uid→uin、reply NT msgId→OB11 id；发送
  方向 at uin→uid、reply OB11 id→NT msgId；失败时原样传递。发送方向 `at.qq` 若已是
  `u_...` NT UID 则直通不再转换；群聊缺 `name` 时按成员缓存补显示名。at 目标最终写进
  NT `atNtUid`（`u_...`），数字 uin 才写 `atUid`——非数字 `atUid` 会被 QQNT 归零成 `0`。
- 群聊 `Peer` 为 `{chatType: GROUP, peerUid: 群号}`；私聊为 `{chatType: C2C, peerUid: uid}`。

## 请求、撤回和临时会话

- 群邀请及申请事件含 `flag`、`doubt`、`group_id` 和 `request_kind`。调用
  `set_group_add_request` 时可原样回传。旧调用可只传 `flag`，必须唯一匹配一条待审通知。
  `get_group_system_msg`
  继续提供数值 `request_id`，并提供完整字符串 `flag` 供审批。
- `group_recall` / `friend_recall` 的 `message_id` 只有在灰条 ID 与同会话的已登记消息
  一致时才会关联，其他情况为 0。排查时保留 `tip_message_id` 与 `tip_message_seq`。
- 群临时消息的 `sub_type` 是 `group`，`temp_source: 0` 表示来源群未知。临时会话的
  poke 在原生 `fromGrpCodeOfTmpChat` 可用时携带实际 `temp_source`。

## 已知缺口

- `offline_file`、poke、好友申请的部分 payload 仍是防御性收窄 + 校准日志状态。
- 通用 `send_msg` 覆盖 text / at / face / image / voice / reply / json（ARK 透传）与
  预处理 video / file；`forward` / `xml` 不走通用发送。
- IPC 桥模式只启动接收链路（`subscribeOnly`），不装配 HTTP/WS、不起心跳、不广播 lifecycle。

> 错误码、字段与边界实测见 [adapter 探针与样本](../../packages/adapter/docs/evidence/probes.md)。

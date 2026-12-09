---
"@napuketto/adapter": minor
"@napuketto/kernel": minor
---

私聊文件收发：`send_private_msg` 支持 `file` 段并发出真正的文件消息（源路径 + `fileMd5`，上传完成才确认）；新增 `get_file` 按消息下载文件内容；入站 `file` 段带 `file_size`；`upload_private_file` 接受 `base64://`。

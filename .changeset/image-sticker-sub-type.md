---
"@napuketto/adapter": patch
"@napuketto/kernel": patch
---

收藏表情收发：OneBot 11 图片段带 `sub_type`（`1` 为收藏表情）与 `summary`，发送时 `sub_type: 1` 以收藏表情发出（缺省 `summary` 为 `[动画表情]`）；Milky 图片段 `sub_type: "sticker"` 双向生效。普通图片不变。

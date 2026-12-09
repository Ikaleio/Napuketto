---
"@napuketto/adapter": patch
---

群系统通知中的管理员任免现在会上报：OneBot 11 发 `group_admin`（`set` / `unset`），Milky 发 `group_admin_change`。重推的通知列表不会重复上报，也不会重放启动前的旧任免。

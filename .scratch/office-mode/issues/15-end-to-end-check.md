# 15 隔离环境的完整检查

Status: done
Blocked by: 05, 14
Spec: ../spec.md（"Windows 真机检查"）

## 验收

- [x] 用独立数据目录走完：开启 → 配对 → 解锁 → 使用 → 锁屏 → 再解锁。
- [x] 强制结束后，在整个数据目录里搜索标记文字，结果为零。
- [x] 记录内存占用和重新打开的时间。
- [x] `vp run check:changed` 通过，3 条在原版代码上同样失败的测试除外。

## Comments

2026-12-24 完成。结果表在规格的"完整检查的结果"。锁屏和睡眠用模拟的系统事件触发，真实的 Win+L 留给任务 16。

检查和审查中发现并修好的三处：

- 改完主题马上切换时，新主题没有保留。
- 旧版配对过的办公电脑清除后只剩空白页，现在说明原因并提供 **Pair again**。
- 能登录 T3 账号的人可以用新的 T3 Connect 设备身份绕开输错次数的上限，现在新设备要先批准。

`vp run check:changed sync/v0.1.17` 里格式、规则、类型、未使用代码和翻译检查都通过。相关测试 443 条通过，3 条失败，换回原版代码同样失败：BrowserSession "remembers approvals across restarts"、DesktopWindow "isolates preview guests"、AssetAccess "moves an HTML preview's revision"。另跑了委派和移交的 61 条测试，全部通过。

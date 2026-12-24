# 15 隔离环境的完整检查

Status: ready-for-agent
Blocked by: 05, 14
Spec: ../spec.md（"Windows 真机检查"）

## 验收

- [ ] 用独立数据目录走完：开启 → 配对 → 解锁 → 使用 → 锁屏 → 再解锁。
- [ ] 强制结束后，在整个数据目录里搜索标记文字，结果为零。
- [ ] 记录内存占用和重新打开的时间。
- [ ] `vp run check:changed` 通过。

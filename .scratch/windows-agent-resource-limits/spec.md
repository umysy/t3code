# 限制 Windows 上代理占用的内存和进程数

Status: needs-info
登记日期：2026-12-25，按 `fork/main` 的 `624e1dd787`（0.1.17-fork.2）核对。

## 现状

正式版已经能在停止代理时清掉它的整棵进程树，并在停止前记录峰值（日志 `Windows agent job metrics before stop`，见 `apps/server/src/process/agentScope.ts`），但没有设任何上限。

## 为什么先不做

上限定得太低会误杀正常的编译和测试。当时决定先收集 1 到 2 天真实使用的峰值，再定数字。

## 待办

- [ ] 从日志里整理峰值内存和进程数。
- [ ] 按数据决定是否设置内存上限（`JobMemoryLimit`）、进程数上限（`ActiveProcessLimit`）和 CPU 限制。
- [ ] 超限时给用户明确的提示，而不是让代理无故消失。

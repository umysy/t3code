# 01 移除旧的办公模式

Status: ready-for-agent
Spec: ../spec.md（"移除旧实现"）

## 要做什么

删掉旧实现，让后面的任务从干净的官方行为开始。

- 服务端：`OfficeAccess.ts` 和它在认证服务、HTTP 接口、主连接里的全部接入点。
- 协议：可信设备接口、`officeSessionRequired`、`canManageOfficeTrustedDevices`。
- 网页：配对页的办公登录分支、可信设备设置。
- 桌面：专用办公窗口和 `T3CODE_DESKTOP_OFFICE_ORIGIN`。

保留 `OfficeCode.ts` 的验证码算法和"请求是否来自本机"的判断，02 会用到。

## 验收

- [x] 代码里不再读取任何旧的办公模式环境变量。
- [x] 没有开启任何功能时，认证行为和官方版本一致，现有认证测试通过。
- [x] 本机桌面应用照常能连上自己的服务。

## Comments

- 2026-12-24：完成。本机桌面应用的判断（`isLoopbackPeerRequest`、`DESKTOP_BOOTSTRAP_SUBJECT`）和验证码算法保留给 02。用户文档在 14 重写。

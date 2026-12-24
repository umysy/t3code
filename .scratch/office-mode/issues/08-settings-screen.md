# 08 设置界面

Status: ready-for-agent
Blocked by: 02, 04, 06
Spec: ../spec.md（"英文界面文案"、"界面与文档"）；用户故事 1–12、15、17、46、48、51

## 要做什么

在 Settings → Sharing & access 加入 Require verification code：开关、二维码绑定、设备列表、恢复被停用的设备。创建配对码时加入选择。

## 验收

- [ ] 文案与规格的表一致，提供全部语言。
- [ ] 开启时手机和平板默认 No code needed，其他默认 Code required。
- [ ] 关闭开关或改成免验证码前，说明这是取消保护。
- [ ] 从其他设备打开时只显示状态和去哪里修改。
- [ ] 检测到旧环境变量时显示提示。
- [ ] 显示每台设备的输错次数。

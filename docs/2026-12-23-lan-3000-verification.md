# 2026-12-23 Windows 宿主端口恢复复验

重装后保留原 TCP 端口转发，分别从 WSL 回环、Windows 回环和 Windows 本机通过有线地址访问 `/api/health`。这三个检查均返回 HTTP 200、`ok=true` 和 `db=ok`。本机通过有线地址访问只验证宿主本机路径，另一台物理局域网设备尚未实测。

物理接口使用 Public 网络配置文件，默认拒绝入站。原规则只适用于 Private，因此新增一条限定到物理有线接口、当前源子网和目的监听地址的 Public TCP 3000 入站规则。读回有效策略核对了配置文件、接口、地址和端口。部署者可以用同一物理子网的另一台设备访问健康端点，并在宿主自然重启后再做一次复验。

回退时在管理员 PowerShell 按实际规则名称删除这条新增规则，随后用 `Get-NetFirewallRule -PolicyStore ActiveStore` 确认它已移除。再次验证原端口转发和两个回环路径，按[隔离恢复](2026-12-23-windows-reinstall-restore.md#回退)决定 worker 是否继续停用。

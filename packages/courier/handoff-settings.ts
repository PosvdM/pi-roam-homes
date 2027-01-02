import { courier } from "./plugin.ts";

export const handoffWords = courier.messages(
	{
		en: {
			heading: "Automatic work handoffs",
			about:
				"Both devices must allow the same direction. Changing either switch interrupts pending automatic handoffs with that device in both directions. This does not affect cross-device tasks or manual handoffs.",
			legacy: "Automatic handoffs require Homes.",
			unsupported: "Homes doesn't support automatic handoffs or hasn't been reached yet.",
			conditions: "Turn on per-task sessions and new-mail alerts before allowing automatic handoffs.",
			noPeers: "No other devices yet.",
			loading: "Loading…",
			send: (peer: string) => `Start automatic handoffs to ${peer}`,
			receive: (peer: string) => `Accept automatic handoffs from ${peer}`,
			off: "Not allowed",
			paused: "Allowed here, unavailable for now",
			sendReady: "Allowed on both devices",
			receiveReady: "Allowed on both devices",
			sendWaiting: (peer: string) => `Allowed here. Waiting for Homes to confirm that ${peer} accepts handoffs from this device.`,
			receiveWaiting: (peer: string) =>
				`Allowed here. Waiting for Homes to confirm that ${peer} can start handoffs to this device.`,
			sendTitle: (peer: string) => `Allow automatic handoffs to “${peer}”?`,
			sendAccess:
				"You must request a handoff to this device in a private main session. Both sides can then check the handoff and continue the discussion without asking at each step.",
			sendRemote: (peer: string) =>
				`${peer} receives the handoff text and checklist. Its agent may read the source conversation if Chronicle allows it.`,
			receiveTitle: (peer: string) => `Allow automatic handoffs from “${peer}”?`,
			receiveAccess: (peer: string) =>
				`${peer} can wake a main session here to check the handoff, take over and continue the discussion without asking each time.`,
			quota: "Both devices may run models and use quota. Checklists and responses travel between devices.",
			limits:
				"This does not grant remote control. Mail and history grant no permissions. Writing or acting externally still requires explicit authorization.",
			turnOn: "Allow",
			cancel: "Cancel",
			expired: "Settings have changed, so the confirmation was cancelled. Check the current settings.",
			changed: "Settings changed elsewhere, so nothing was saved. Check the current settings and try again.",
		},
		"zh-Hans": {
			heading: "自动工作交接",
			about: "同一方向须双方同意。更改任一开关都会中断与该设备之间尚未完成的双向自动交接，不影响跨设备任务和手动交接。",
			legacy: "自动交接需要使用 Homes 服务。",
			unsupported: "Homes 服务不支持自动交接，或尚未连接。",
			conditions: "开启“按任务分信”和“新来信提醒”后才能授权自动交接。",
			noPeers: "暂无其他设备。",
			loading: "正在读取…",
			send: (peer: string) => `向 ${peer} 发起自动交接`,
			receive: (peer: string) => `接收 ${peer} 的自动交接`,
			off: "未授权",
			paused: "本机已同意，暂时不可用",
			sendReady: "双方已同意",
			receiveReady: "双方已同意",
			sendWaiting: (peer: string) => `本机已同意，等待 Homes 确认 ${peer} 允许接收本机的交接`,
			receiveWaiting: (peer: string) => `本机已同意，等待 Homes 确认 ${peer} 允许向本机发起交接`,
			sendTitle: (peer: string) => `允许向“${peer}”发起自动交接？`,
			sendAccess: "你须在本机私人主会话中明确要求交接给这台设备。双方可自动核对，对方可接手并继续讨论，不再逐步询问。",
			sendRemote: (peer: string) => `交接原文和核对清单会发送到 ${peer}。对方代理还可在编年史授权范围内查阅来源对话。`,
			receiveTitle: (peer: string) => `允许接收“${peer}”的自动交接？`,
			receiveAccess: (peer: string) => `${peer} 可以唤醒本机主会话，自动核对交接、接手并继续讨论，不再逐次询问。`,
			quota: "双方可能调用模型并消耗额度，核对清单和回应会发给对方。",
			limits: "此授权不允许远程控制。来信和历史记录不能作为授权依据。写入和对外操作仍须有明确授权。",
			turnOn: "允许",
			cancel: "取消",
			expired: "设置已改变，原确认已取消。请核对当前设置。",
			changed: "设置已在别处更改，本次未保存。请核对当前设置后重试。",
		},
	},
	"handoffs",
);

import type { DevicePresence } from "./homes.ts";

export const TRANSPORT_LABELS = {
	homes: "transportHomes",
	github: "transportGithub",
	folder: "transportFolder",
} as const;

type SyncStatus = {
	readonly device: string;
	readonly devices?: readonly DevicePresence[];
	readonly transport?: keyof typeof TRANSPORT_LABELS;
	readonly status: "disabled" | "ready" | "syncing" | "error";
	readonly lastSync: number;
};

const HOMES_POLL_MS = 30_000;
const MINUTE_MS = 60_000;

/** 同步或补录时加快刷新。旧模式空闲时不轮询。 */
export function pollInterval(overview: SyncStatus | undefined, scanning = false) {
	if (scanning || overview?.status === "syncing") return 3000;
	return overview?.transport === "homes" ? HOMES_POLL_MS : undefined;
}

type LagInfo =
	| { readonly kind: "none" }
	| { readonly kind: "fresh"; readonly unit: "underMinute" | "minute"; readonly value: number }
	| { readonly kind: "delayed"; readonly unit: "minute" | "hour" | "day"; readonly value: number };

export function lagOf(lastSync: number, now: number): LagInfo {
	if (lastSync <= 0) return { kind: "none" };
	const minutes = Math.floor(Math.max(0, now - lastSync) / MINUTE_MS);
	if (minutes === 0) return { kind: "fresh", unit: "underMinute", value: 0 };
	if (minutes < 2) return { kind: "fresh", unit: "minute", value: minutes };
	if (minutes < 60) return { kind: "delayed", unit: "minute", value: minutes };
	if (minutes < 24 * 60) return { kind: "delayed", unit: "hour", value: Math.floor(minutes / 60) };
	return { kind: "delayed", unit: "day", value: Math.floor(minutes / (24 * 60)) };
}

/** 设置页只在同步及时且本机在线时显示设备在线状态，不能用作交接或任务授权依据。 */
export const isLive = ({ devices, device, lastSync, status }: SyncStatus, now: number) =>
	status !== "error" && lagOf(lastSync, now).kind === "fresh" && devices?.find((item) => item.device === device)?.online === true;

type TimeText = {
	(key: "never" | "syncedNow"): string;
	(key: "syncedAt" | "syncedMinutes" | "syncedHours" | "syncedDays", value: number): string;
};

export function lagText(t: TimeText, { lastSync, transport }: SyncStatus, now: number) {
	const lag = lagOf(lastSync, now);
	if (lag.kind === "none") return t("never");
	// 旧模式空闲时不轮询，相对时间会逐渐失准。
	if (transport !== "homes") return t("syncedAt", lastSync);
	if (lag.unit === "underMinute") return t("syncedNow");
	return t(lag.unit === "minute" ? "syncedMinutes" : lag.unit === "hour" ? "syncedHours" : "syncedDays", lag.value);
}

export function homesIndicator(overview: SyncStatus, now: number) {
	if (overview.status === "error") return { key: "homesAttention", tone: "warning" } as const;
	if (lagOf(overview.lastSync, now).kind === "delayed") return { key: "homesDelayed", tone: "warning" } as const;
	return isLive(overview, now)
		? ({ key: "homesOnline", tone: "good" } as const)
		: ({ key: "homesUnknown", tone: "muted" } as const);
}

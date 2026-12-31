/** 只传输密文。id 是完整密文的 SHA-256（小写十六进制）。 */
export interface Remote {
	list(signal?: AbortSignal): Promise<string[]>;
	get(id: string, signal?: AbortSignal): Promise<Uint8Array>;
	put(id: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
}
export const maxBlobBytes = 512 * 1024;

/** 仅允许显示传输层生成的固定错误，不传出响应内容、路径或凭据。 */
export class RemoteIssue extends Error {
	// 仓库权限等全局错误停止整轮；单次请求超时只结束下载；单块缺失时继续读下一块。
	readonly stop: "round" | "downloads" | "item";
	constructor(message: string, stop: RemoteIssue["stop"] = "round") {
		super(message);
		this.stop = stop;
	}
}

/** 响应完整，但无法作为有效分块导入。它不应阻塞同一清单的其他分块。 */
export class InvalidBlob extends Error {}

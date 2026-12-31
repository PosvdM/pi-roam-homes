import {
	createCipheriv,
	createDecipheriv,
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	hkdfSync,
	type KeyObject,
	randomBytes,
	sign,
	verify,
} from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { maxBlobBytes } from "./remote.ts";

export type Service = "chronicle" | "courier";
export type Identity = {
	device: string;
	secret: string;
	signingKey: string;
	trusted: Record<string, string>;
	revoked?: Record<string, string>;
};
export const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export function checkDevice(value: unknown): asserts value is string {
	if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(value))
		throw new Error("设备名应为 1 至 40 位小写字母、数字、短横线或下划线，并以字母或数字开头");
}
export function identity(device: string, secret = randomBytes(32).toString("base64url")): Identity {
	checkDevice(device);
	const pair = generateKeyPairSync("ed25519");
	const signingKey = pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
	const key = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
	return { device, secret, signingKey, trusted: { [device]: key } };
}
function decode(value: string) {
	const buf = Buffer.from(value, "base64url");
	if (buf.toString("base64url") !== value) throw new Error("密钥格式错误");
	return buf;
}
export class UnknownDevice extends Error {
	readonly nameOfDevice: string;
	constructor(name: string) {
		super("设备未配对");
		this.nameOfDevice = name;
	}
}
export class RevokedDevice extends Error {
	readonly nameOfDevice: string;
	constructor(name: string) {
		super("设备已撤销");
		this.nameOfDevice = name;
	}
}
// 身份、签名、时间和内容都在密文中。签名前固定协议与用途，两个插件不能互相重放消息。
export class Codec {
	readonly device: string;
	readonly #signing: KeyObject;
	readonly #trusted = new Map<string, KeyObject>();
	readonly #revoked = new Map<string, KeyObject>();
	readonly #key: Buffer;
	readonly #domain: Buffer;
	constructor(service: Service, config: Identity) {
		checkDevice(config.device);
		this.device = config.device;
		const secret = decode(config.secret);
		if (secret.length !== 32) throw new Error("恢复密钥必须是 32 字节");
		this.#domain = Buffer.from(`pi-homes/${service}/1\0`);
		this.#key = Buffer.from(hkdfSync("sha256", secret, "", this.#domain, 32));
		this.#signing = createPrivateKey({ key: decode(config.signingKey), format: "der", type: "pkcs8" });
		const seen = new Set<string>();
		for (const [name, encoded] of [...Object.entries(config.trusted), ...Object.entries(config.revoked ?? {})]) {
			checkDevice(name);
			const publicKey = createPublicKey({ key: decode(encoded), format: "der", type: "spki" });
			if (
				publicKey.asymmetricKeyType !== "ed25519" ||
				seen.has(encoded) ||
				publicKey.export({ format: "der", type: "spki" }).toString("base64url") !== encoded
			)
				throw new Error("设备公钥不正确或重复");
			seen.add(encoded);
			if (Object.hasOwn(config.revoked ?? {}, name)) this.#revoked.set(name, publicKey);
			else this.#trusted.set(name, publicKey);
		}
		if (
			this.#signing.asymmetricKeyType !== "ed25519" ||
			this.#trusted.get(this.device)?.export({ format: "jwk" }).x !== this.#signing.export({ format: "jwk" }).x
		)
			throw new Error("本机公私钥不匹配");
	}
	revoked(name: string) {
		return this.#revoked.has(name);
	}
	trusts(name: string) {
		return this.#trusted.has(name);
	}
	seal(data: unknown): Buffer {
		const payload = Buffer.from(JSON.stringify([this.device, data]));
		if (payload.length > maxBlobBytes) throw new Error("内容超过分块上限");
		const signature = sign(null, Buffer.concat([this.#domain, payload]), this.#signing);
		const nonce = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
		cipher.setAAD(this.#domain);
		const body = cipher.update(deflateRawSync(Buffer.concat([signature, payload])));
		const bytes = Buffer.concat([nonce, body, cipher.final(), cipher.getAuthTag()]);
		if (bytes.length > maxBlobBytes) throw new Error("密文超过分块上限");
		return bytes;
	}
	open(input: Uint8Array) {
		if (input.byteLength > maxBlobBytes || input.byteLength < 29) throw new Error("密文长度错误");
		const decipher = createDecipheriv("aes-256-gcm", this.#key, input.subarray(0, 12));
		decipher.setAAD(this.#domain);
		decipher.setAuthTag(input.subarray(-16));
		const signed = inflateRawSync(Buffer.concat([decipher.update(input.subarray(12, -16)), decipher.final()]), {
			maxOutputLength: maxBlobBytes + 64,
		});
		const payload = signed.subarray(64);
		const envelope: unknown = JSON.parse(payload.toString());
		if (!Array.isArray(envelope) || envelope.length !== 2) throw new Error("信封格式错误");
		const [device, data] = envelope;
		const key = this.#trusted.get(device) ?? this.#revoked.get(device);
		if (!key) {
			checkDevice(device);
			throw new UnknownDevice(device);
		}
		if (!verify(null, Buffer.concat([this.#domain, payload]), key, signed.subarray(0, 64))) throw new Error("未受信设备或签名错误");
		if (this.revoked(device)) throw new RevokedDevice(device);
		return { device: device as string, data: data as unknown };
	}
}

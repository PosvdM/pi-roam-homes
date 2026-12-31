import { type Caller, type Context, callerKeyOf, forbidden, PI_WORKSPACE, type Reference, until } from "@earendil-works/pi-roam/v1";
import { OwnerAccess, RolePersons } from "@earendil-works/pi-roam/v1/server";

/** 会话工具只能辨认会话，无法确认是哪位成员要求检索。因此只在没有其他成员的实例上开放。 */
export function gate(
	caller: Caller,
	self: {
		get: (kind: typeof OwnerAccess, params: { callerKey: ReturnType<typeof callerKeyOf> }) => Reference<typeof OwnerAccess>;
	} & { get: (kind: typeof RolePersons, params: { workspace: typeof PI_WORKSPACE }) => Reference<typeof RolePersons> },
) {
	const people = self.get(RolePersons, { workspace: PI_WORKSPACE }).persons;
	const owner = caller.kind === "person" ? self.get(OwnerAccess, { callerKey: callerKeyOf(caller) }).owner : undefined;
	return async (ctx: Context, allowAgent = false) => {
		if (owner && (await until(owner, () => true, ctx))) return;
		if (allowAgent && caller.kind === "agent" && (await until(people, () => true, ctx)).length === 1) return;
		throw forbidden("只允许实例所有者或单人实例中已授权的会话访问");
	};
}

// 字段名可以带命名空间、环境变量前缀或驼峰前缀；匹配后缀和赋值符，再判断值是不是占位说明。
const assignment = /(?:api[ _-]?key|token|password|secret|密码|密钥|口令|令牌)["']?\s*([:：=]|是)\s*/giu;
function hasSecretValue(text: string) {
	for (const match of text.matchAll(assignment)) {
		const value = text.slice(match.index + match[0].length);
		if (!value || /^(?:null|无|已撤销)(?=$|[\s,，。;；}])/iu.test(value)) continue;
		if (match[1] === ":" && /^string\s*[,;}]/u.test(value)) continue;
		if (match[1] === "是" && /^什么/u.test(value)) continue;
		return true;
	}
	return false;
}

/** 命中常见凭据标记时，整条跳过。不能据此判断其余文字不含敏感内容。 */
export function sensitive(text: string) {
	if (
		/-----BEGIN [A-Z ]*PRIVATE KEY-----|(?<![a-z0-9])(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{12,}|https?:\/\/[^/:\s]+:[^/\s]+@/iu.test(
			text,
		)
	)
		return true;
	if (/\b(?:authorization\s*:\s*(?:basic|bearer)\s+\S+|bearer\s+\S{8,})/iu.test(text)) return true;
	for (const match of text.matchAll(/\bbasic\s+([a-z0-9+/]{6,}={0,2})/giu)) {
		if (Buffer.from(match[1], "base64").includes(58)) return true;
	}
	return hasSecretValue(text);
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** 从 UUID 或会话链接中取出会话 ID。链接的 /w/ 后依次是各级工作区 ID，最后一级是会话。 */
export function sessionOf(input: string): string | undefined {
	const text = input.trim();
	if (UUID.test(text)) return text.toLowerCase();
	const base = "http://localhost";
	if (!URL.canParse(text, base)) return undefined;
	const segments = new URL(text, base).pathname.split("/");
	const start = segments.indexOf("w");
	if (start < 0) return undefined;
	let session: string | undefined;
	for (const segment of segments.slice(start + 1)) {
		if (!UUID.test(segment)) break;
		session = segment.toLowerCase();
	}
	return session;
}

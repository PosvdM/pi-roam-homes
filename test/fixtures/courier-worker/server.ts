import { allow, constant, defineFacet, deny, forbidden } from "@earendil-works/pi-roam/v1";
import { Sink } from "./store.ts";
import { Reports, type WorkReport } from "./work-contract.ts";

// 服务端重启会重新载入本模块，绑定和报告保存在进程的全局对象中，跨重启保留。
const kept = globalThis as typeof globalThis & {
	courierWorkTest?: { bound: Map<string, { session: string; allowed: boolean }>; stored: Map<string, WorkReport> };
};
kept.courierWorkTest ??= { bound: new Map(), stored: new Map() };
const { bound, stored } = kept.courierWorkTest;
let fault = { kind: "none", times: 0, skip: 0 };
const counts = { leases: 0, reports: 0, held: 0 };
const never = () => {
	counts.held++;
	return new Promise<never>(() => {});
};
function take(...kinds: string[]) {
	if (!kinds.includes(fault.kind) || fault.times === 0) return "none";
	if (fault.skip > 0) {
		fault.skip--;
		return "none";
	}
	fault.times--;
	return fault.kind;
}

export default defineFacet((host) => {
	host.serve(Sink, () => ({
		bind: async ({ task, session, allowed }) => {
			bound.set(task, { session, allowed });
			return null;
		},
		lease: async ({ task, session }) => {
			counts.leases++;
			if (take("hold-lease") !== "none") return never();
			const row = bound.get(task);
			return row?.session === session && row.allowed;
		},
		report: async ({ session, report }) => {
			counts.reports++;
			const now = take("down", "lost-ack", "hold-report", "hold-ack");
			if (now === "down") throw new Error("模拟：服务端不可用");
			if (now === "hold-report") return never();
			if (bound.get(report.task)?.session !== session) throw forbidden("任务不属于此会话");
			const key = JSON.stringify([report.task, report.round]);
			if (!stored.has(key)) stored.set(key, { ...report });
			if (now === "lost-ack") throw new Error("模拟：已写入但确认丢失");
			if (now === "hold-ack") return never();
			return null;
		},
		results: async ({ task }) => [...stored.values()].filter((row) => row.task === task).map((row) => ({ ...row })),
		fault: async (next) => {
			fault = { ...next };
			return null;
		},
		counts: async () => ({ ...counts }),
	}));
	host.serve(
		Reports,
		({ session }, _principal, _admitted, self) => {
			const sink = self.get(Sink, {});
			return {
				lease: (round, ctx) => sink.lease({ ...round, session }, ctx),
				report: (report, ctx) => sink.report({ session, report }, ctx),
			};
		},
		{
			admit: ({ session }, principal) =>
				constant(principal.kind === "worker" && principal.session === session ? allow({}) : deny("仅限该会话自己的进程")),
		},
	);
});

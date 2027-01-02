import { randomUUID } from "node:crypto";
import { bool, checkValue, int, obj, oneOf, opt, str } from "@earendil-works/pi-roam/v1";
import { digest } from "../core/device.ts";
import type { HandoffPermit, HandoffPolicy, Hub } from "../core/homes.ts";
import { ensure } from "./post.ts";
import type { PeerPolicy, TaskAccess } from "./task-schema.ts";

const Policy = obj({
	kind: oneOf("handoffPolicy"),
	at: int({ min: 0, max: Number.MAX_SAFE_INTEGER }),
	to: str({ min: 1, max: 40 }),
	send: bool(),
	receive: bool(),
	revision: opt(str({ min: 65, max: 65 })),
});
type Confirmed = { id: string; seq: number; data: HandoffPolicy };

/** 双方最近确认的策略按服务端序号重建。本机的同意只来自本地操作，不能通过同步、重放或对方的来信取得。 */
export class HandoffBook {
	readonly #hub: Hub<"courier">;
	readonly #enabled: () => boolean;
	readonly #confirmed = new Map<string, Confirmed>();
	readonly #pending = new Map<string, HandoffPolicy>();
	constructor(hub: Hub<"courier">, enabled: () => boolean) {
		this.#hub = hub;
		this.#enabled = enabled;
		hub.db.exec(`CREATE TABLE IF NOT EXISTS handoff_policies(peer TEXT PRIMARY KEY,revision TEXT NOT NULL,send INTEGER NOT NULL,receive INTEGER NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS handoff_unsettled(peer TEXT PRIMARY KEY,revision TEXT NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS handoff_bindings(letter TEXT PRIMARY KEY, session TEXT NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS handoff_continuations(letter TEXT PRIMARY KEY, session TEXT NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS handoff_rechecks(letter TEXT PRIMARY KEY,session TEXT NOT NULL,next TEXT NOT NULL,round INTEGER NOT NULL,pending INTEGER NOT NULL) STRICT;`);
	}
	get supported() {
		return this.#hub.supportsContinuity?.() === true;
	}
	get available() {
		return this.supported && this.#enabled();
	}
	get fresh() {
		return this.#hub.live?.() === true;
	}
	consume(device: string, id: string, seq: number, data: HandoffPolicy) {
		ensure(
			!checkValue(Policy, data) && (device === this.#hub.device || data.to === this.#hub.device) && data.to !== device,
			"交接授权格式错误",
		);
		if (seq === 0) {
			ensure(device === this.#hub.device, "对方授权未经确认");
			// 首次入队和本机授权在同一事务中写入。重放旧队列时也登记，已被新策略取代的除外。
			if ((data.send || data.receive) && this.#row(data.to)?.revision === id)
				this.#hub.db.prepare("INSERT OR REPLACE INTO handoff_unsettled VALUES(?,?)").run(data.to, id);
			this.#pending.set(id, data);
			return;
		}
		this.#pending.delete(id);
		if (device === this.#hub.device) this.#settle(data.to, id);
		const pair = this.#pair(device, data.to);
		if ((this.#confirmed.get(pair)?.seq ?? 0) < seq) this.#confirmed.set(pair, { id, seq, data });
	}
	#settle(peer: string, id: string) {
		this.#hub.db.prepare("DELETE FROM handoff_unsettled WHERE peer=? AND revision=?").run(peer, id);
	}
	rejected(id: string, data: HandoffPolicy, status: number) {
		this.#pending.delete(id);
		if (!data.send && !data.receive) return;
		// 服务端因登记变更拒绝开启时会在同一事务中撤销旧策略。其他拒收未必会撤权。
		if (status === 403) this.#settle(data.to, id);
		else this.#closeIfCurrent(data.to, id);
	}
	#closeIfCurrent(peer: string, id: string) {
		const row = this.#row(peer);
		if (row?.revision === id && (row.send || row.receive)) this.#save(peer, false, false);
	}
	/** Hub 删除队列项后才通知拒收。若中途退出，完整回放后既未确认也未排队的本机策略须补交一次全关。 */
	recover() {
		for (const row of this.#hub.db.prepare("SELECT peer,revision FROM handoff_unsettled").all()) {
			const id = String(row.revision);
			if (!this.#pending.has(id)) this.#closeIfCurrent(String(row.peer), id);
		}
	}
	#pair(from: string, to: string) {
		return JSON.stringify([from, to]);
	}
	#row(peer: string) {
		return this.#hub.db.prepare("SELECT revision,send,receive FROM handoff_policies WHERE peer=?").get(peer) as
			| { revision: string; send: number; receive: number }
			| undefined;
	}
	#registration(peer: string) {
		const value = this.#hub.handoffRevision?.(peer);
		return value?.length === 65 ? value : undefined;
	}
	#mine(peer: string) {
		const row = this.#row(peer);
		if (!row) return;
		const current = this.#confirmed.get(this.#pair(this.#hub.device, peer));
		const pending = this.#pending.get(row.revision);
		const data = pending ?? (current?.id === row.revision ? current.data : undefined);
		if (!data || data.to !== peer || data.send !== !!row.send || data.receive !== !!row.receive) return;
		if ((data.send || data.receive) && (!data.revision || data.revision !== this.#registration(peer))) return;
		return { ...row, seq: pending ? 0 : (current?.seq ?? 0) };
	}
	/** 页面带回本机策略和打开时的登记版本。服务端拒绝待发授权后，页面看到的开关也会失效。 */
	#view(peer: string) {
		const local = this.#mine(peer);
		const send = !!local?.send;
		const receive = !!local?.receive;
		const prefix = `${this.#row(peer)?.revision ?? ""}:`;
		const state = prefix + Number(send) + Number(receive);
		const revision = state + (this.#registration(peer) ?? "");
		return { prefix, state, revision, send, receive };
	}
	#trusted(peer: string) {
		return peer !== this.#hub.device && this.#hub.devices().some(({ device }) => device === peer);
	}
	permit(peer: string, sending: boolean, before = 0): HandoffPermit | undefined {
		if (!this.available || !this.#trusted(peer)) return;
		const mine = this.#mine(peer);
		const theirs = this.#confirmed.get(this.#pair(peer, this.#hub.device));
		if (
			!mine?.seq ||
			!theirs?.data.revision ||
			theirs.data.revision !== this.#registration(peer) ||
			(before > 0 && (mine.seq >= before || theirs.seq >= before))
		)
			return;
		if (sending && mine.send && theirs.data.receive) return { consent: mine.revision, grant: theirs.id };
		if (!sending && mine.receive && theirs.data.send) return { consent: theirs.id, grant: mine.revision };
	}
	access(peers: string[]): TaskAccess {
		return {
			supported: this.supported,
			enabled: this.#enabled(),
			peers: peers.map((peer) => {
				const { revision, send, receive } = this.#view(peer);
				return {
					peer,
					revision,
					send,
					receive,
					canSend: !!this.permit(peer, true),
					canReceive: !!this.permit(peer, false),
				};
			}),
		};
	}
	policy({ peer, revision, send, receive }: PeerPolicy) {
		const view = this.#view(peer);
		const opening = send || receive;
		// 换代时仍可关闭原策略，但不能用过期页面覆盖后来另行设置的授权。
		ensure(opening ? revision === view.revision : revision.startsWith(view.prefix), "交接授权已变更，请刷新后重试");
		if ((send && !view.send) || (receive && !view.receive)) {
			ensure(this.#enabled(), "请在单人实例中开启按任务分信和新来信提醒");
			ensure(this.supported, "请连接支持自动交接的 Homes 服务");
			ensure(this.#trusted(peer), "请指定另一台受信设备");
		} else ensure(this.#row(peer) || this.#trusted(peer), "找不到该设备");
		const registration = opening ? revision.slice(view.state.length) : undefined;
		ensure(!opening || registration, "无法核实设备登记版本，请连接 Homes 并刷新后重试");
		if (this.#mine(peer) && send === view.send && receive === view.receive) return;
		this.#save(peer, send, receive, registration);
	}
	#save(to: string, send: boolean, receive: boolean, revision?: string) {
		const key = digest(randomUUID());
		const data: HandoffPolicy = { kind: "handoffPolicy", to, at: Date.now(), send, receive, ...(revision ? { revision } : {}) };
		this.#hub.publish({ key, data }, () => {
			this.#hub.db
				.prepare("INSERT OR REPLACE INTO handoff_policies VALUES(?,?,?,?)")
				.run(to, `${this.#hub.device}/${key}`, Number(send), Number(receive));
			if (!send && !receive) this.#hub.db.prepare("DELETE FROM handoff_unsettled WHERE peer=?").run(to);
		});
	}
	suspend() {
		for (const { peer } of this.#hub.db.prepare("SELECT peer FROM handoff_policies WHERE send OR receive").all())
			this.#save(String(peer), false, false);
	}
	canPush(id: string, data: HandoffPolicy) {
		return (
			(!data.send && !data.receive) ||
			(this.#enabled() &&
				this.supported &&
				this.#trusted(data.to) &&
				!!data.revision &&
				data.revision === this.#registration(data.to) &&
				this.#row(data.to)?.revision === id)
		);
	}
	/** 收信只绑定第一次自动建立的会话或收信时已有的会话。手动换绑留下空记录，即使再换回也不继承旧权限。 */
	bind(id: string, session: string) {
		this.#hub.db.prepare("INSERT OR IGNORE INTO handoff_bindings VALUES(?,?)").run(id, session);
	}
	block(id: string) {
		this.#hub.db.prepare("INSERT OR REPLACE INTO handoff_bindings VALUES(?,'')").run(id);
		this.continued(id);
		this.#hub.db.prepare("UPDATE handoff_rechecks SET pending=0 WHERE letter=? AND pending=1").run(id);
	}
	bound(id: string, session: string) {
		return !!session && this.#hub.db.prepare("SELECT session FROM handoff_bindings WHERE letter=?").get(id)?.session === session;
	}
	/** 与 take 一起入队，崩溃或超时后仍可在确认时补发提醒。 */
	awaiting(id: string, session: string) {
		this.#hub.db.prepare("INSERT OR REPLACE INTO handoff_continuations VALUES(?,?)").run(id, session);
	}
	pending(session: string) {
		return this.#hub.db
			.prepare("SELECT letter FROM handoff_continuations WHERE session=?")
			.all(session)
			.map((row) => String(row.letter));
	}
	continued(id: string) {
		this.#hub.db.prepare("DELETE FROM handoff_continuations WHERE letter=?").run(id);
	}
	/**
	 * 代理核对或提交时因连接中断受阻，记下届时应做的 next。每次受阻都换一个编号，编号写入提醒的幂等键。
	 * 登记取代同一步骤的原提醒和接续提醒：它们可能已写入会话但未记下，再用原幂等键投递不会唤醒代理。
	 * 已告知可以接续的信不再登记。
	 */
	interrupted(id: string, session: string, next: string) {
		this.#hub.atomic(() => {
			this.#hub.db
				.prepare(`INSERT INTO handoff_rechecks VALUES(?,?,?,1,1) ON CONFLICT(letter) DO UPDATE
 SET session=excluded.session,next=excluded.next,round=round+1,pending=1 WHERE next<>'resumed'`)
				.run(id, session, next);
			this.continued(id);
		});
	}
	/** 这一步是否登记过受阻。登记过的步骤不再投递原提醒，代理随后得到答复时也一样。 */
	superseded(id: string, next: string) {
		return this.#hub.db.prepare("SELECT next FROM handoff_rechecks WHERE letter=?").get(id)?.next === next;
	}
	/** 代理已得到可靠的答复，不必再提醒。得知可以接续时，尚未投递的接续提醒也一并取消。 */
	answered(id: string, session: string, next: string) {
		if (next === "continue")
			this.#hub.atomic(() => {
				this.#hub.db
					.prepare(`INSERT INTO handoff_rechecks VALUES(?,?,'resumed',0,0) ON CONFLICT(letter) DO UPDATE
 SET next='resumed',pending=0 WHERE next<>'resumed'`)
					.run(id, session);
				this.continued(id);
			});
		else this.#hub.db.prepare("UPDATE handoff_rechecks SET pending=0 WHERE letter=? AND pending=1").run(id);
	}
	rechecks(session: string) {
		return this.#hub.db
			.prepare("SELECT letter,next,round FROM handoff_rechecks WHERE session=? AND pending=1 ORDER BY rowid")
			.all(session)
			.map((row) => ({ id: String(row.letter), next: String(row.next), round: Number(row.round) }));
	}
	rechecked(id: string, round: number) {
		this.#hub.db.prepare("UPDATE handoff_rechecks SET pending=0 WHERE letter=? AND round=? AND pending=1").run(id, round);
	}
}

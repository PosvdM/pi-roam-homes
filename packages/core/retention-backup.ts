/** 备份只用哈希核对历史，不含正文、标题、设备名和会话编号。e 标识会话、信件或任务，u 标识事件。 */
export type BackupTip = { e: string; u: string };

/**
 * body 的正文在同一份快照里。active 是尚未永久收录而未导出的页。
 * mark 没有可导出的正文，包括禁录、永久收录、切换，以及已清除的页。
 */
export type BackupEvent = BackupTip & { seq: number; kind: "body" | "active" | "mark" };

/** 只在数据库切换到永久收录备份后提供。须与快照的其余部分一起原样传给 renderBackup。 */
export type BackupRetention = {
	v: 1;
	/** freeze 是切换前最后一次备份的最大序号，0 表示从未备份。id 由切换事件的随机标识得出，用来区分不同的库。 */
	cutover: { id: string; seq: number; freeze: number; tip: BackupTip | null };
	/** 已永久收录和已禁录的会话，不重叠。 */
	permanent: string[];
	forgotten: string[];
	/** 数据库的全部事件，按 seq 升序。 */
	events: BackupEvent[];
};

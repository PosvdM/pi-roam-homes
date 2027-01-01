/** 消息会直接显示给运维人员，不能包含正文、标题或凭据。 */
export class BackupError extends Error {
	constructor(message, code = "BACKUP_ERROR") {
		super(message);
		this.name = "BackupError";
		this.code = code;
	}
}

export class BackupConflictError extends BackupError {
	constructor(message, conflicts, rootReadmeConflict) {
		super(message, rootReadmeConflict ? "ROOT_README_CONFLICT" : "FILE_CONFLICT");
		this.name = "BackupConflictError";
		this.conflicts = conflicts;
		this.rootReadmeConflict = rootReadmeConflict;
	}
}

export class BackupSafetyError extends BackupError {
	constructor(message, code = "SAFETY_GUARD", details = undefined) {
		super(message, code);
		this.name = "BackupSafetyError";
		this.details = details;
	}
}

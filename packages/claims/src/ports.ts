import type {
	Prerequisite,
	ScheduledWork,
	TicketRecord,
	TicketState,
} from "../../lifecycle/src/index.js";

/** Every document read through one snapshot belongs to the same version. */
export type Snapshot = {
	version: string | undefined;
	paths: string[];
	read(path: string): Promise<unknown>;
};
/** Where the factory keeps its own records. */
export type StateStore = {
	snapshot(): Promise<Snapshot>;
	/**
	 * Saves all changes together, or none. Answers false when somebody saved
	 * after the snapshot was taken: read again and decide again.
	 */
	commit(
		base: Snapshot,
		changes: Record<string, unknown>,
		message: string,
	): Promise<boolean>;
};

export type Authorization = {
	authorizedBy: string;
	/** Name and ID of the App that passed it on, if GitHub named one. */
	authorizedVia?: string;
	/** Tells this act of authorizing from an earlier or later one. */
	grant: string;
	at: Date;
};

/** The ticket tracker. Every change can be repeated without a second effect. */
export type TicketTracker = {
	read(ticket: number): Promise<{
		title: string;
		body: string;
		author: string;
		open: boolean;
		states: TicketState[];
		contentDigest: string;
	}>;
	open(): Promise<number[]>;
	setState(ticket: number, state: TicketState): Promise<void>;
	/** Also checks `others`, which may not be on the ticket itself. */
	openBlockers(
		ticket: number,
		others?: Prerequisite[],
	): Promise<Prerequisite[]>;
	/** Whoever authorized the work, if they had the authority to. */
	authorization(ticket: number): Promise<Authorization | undefined>;
	commentOnce(ticket: number, key: string, text: string): Promise<void>;
	/** Changes the comment with this key, or writes it for the first time. */
	commentInPlace(ticket: number, key: string, text: string): Promise<void>;
	/** Whether the reporter or a trusted person wrote after such a comment. */
	hasReply(ticket: number, kind: string): Promise<boolean>;
	/** Closes it as completed, unless a person closed it already. */
	close(ticket: number): Promise<void>;
	/**
	 * Opens a ticket of the factory's own, unless one of the same kind is still
	 * open that shares a key with it. Also when several processes ask at once,
	 * one remains.
	 */
	openOnce(input: {
		kind: string;
		keys: string[];
		title: string;
		body: string;
		/** Whether it is there to inform people, and no work for the factory. */
		isNotice?: true;
	}): Promise<{ number: number; isNew: boolean }>;
	/** Whether `openOnce` would find such a ticket, and open none. */
	hasOpened(input: { kind: string; keys: string[] }): Promise<boolean>;
	/** Who closed an issue. Nothing while it is open. */
	closing(issue: number): Promise<Closing | "missing" | undefined>;
	reopen(issue: number): Promise<void>;
};
export type Closing = {
	id: string;
	/** Set only for a person who may decide for the project. */
	by?: string | undefined;
};

export type PullRequests = {
	read(pullRequest: number): Promise<{
		head: string;
		open: boolean;
		/** Set once the pull request was merged. */
		mergeCommit?: string | undefined;
		mergedBy?: string | undefined;
	}>;
	/** Changes the comment with this key, or writes it for the first time. */
	commentInPlace(pullRequest: number, key: string, text: string): Promise<void>;
	/**
	 * Finds what this run published for the ticket, even if it never said so. If
	 * the run stopped before opening the pull request, this opens it.
	 */
	completePublication(
		record: TicketRecord,
		runId: string,
	): Promise<{ pullRequest: number; head: string } | undefined>;
};

/** The only way in which the factory merges. */
export const mergeMethod = "merge";
/** What the Git host shows about a merge that somebody asked for. */
export type MergeResult =
	| {
			kind: "merged";
			/** The commit that was merged, and the one that came of it. */
			head: string;
			mergeCommit: string;
			mergedBy?: string | undefined;
	  }
	| { kind: "not-merged" }
	| { kind: "unknown"; why: string };

/** What was decided about a commit. */
export type MergeGate = {
	head: string;
	state: TicketState;
	approvedBy?: string | undefined;
	/** Identifies the decision, so that showing it again adds nothing. */
	evidence: string;
	decidedAt: string;
	/** Nobody should merge now, whatever was decided about this commit. */
	isPaused?: boolean;
};
/** What stands between a pull request and its merge. */
export type Gate = {
	show(gate: MergeGate): Promise<void>;
	/** What the project's checks and its people say now. */
	read(
		pullRequest: number,
		head: string,
	): Promise<{
		/** Whether every check still allows a merge. */
		checksHold: boolean;
		/** Names of those that passed. */
		passed: string[];
		/** Whether the checks alone show that it works. Some passed, and the project requires none that was skipped. */
		isProven: boolean;
		/** Who approved exactly this commit. */
		approvedBy?: string | undefined;
		/** Whether somebody with a say asks for changes. */
		isDisputed: boolean;
	}>;
};

/** Starts work. Repeating it wastes a run at worst, since tickets are claimed. */
export type Schedule = (ticket: number, work: ScheduledWork) => Promise<void>;

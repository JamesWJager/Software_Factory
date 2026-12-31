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
	/** Whether the reporter or a trusted person wrote after such a comment. */
	hasReply(ticket: number, kind: string): Promise<boolean>;
	close(ticket: number): Promise<void>;
};

export type PullRequests = {
	read(pullRequest: number): Promise<{
		head: string;
		open: boolean;
		/** Set once the pull request was merged. */
		mergeCommit?: string | undefined;
	}>;
	/**
	 * Finds what this run published for the ticket, even if it never said so. If
	 * the run stopped before opening the pull request, this opens it.
	 */
	completePublication(
		record: TicketRecord,
		runId: string,
	): Promise<{ pullRequest: number; head: string } | undefined>;
};

/** Starts work. Repeating it wastes a run at worst, since tickets are claimed. */
export type Schedule = (ticket: number, work: ScheduledWork) => Promise<void>;

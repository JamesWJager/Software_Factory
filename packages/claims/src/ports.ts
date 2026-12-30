import type {
	Prerequisite,
	ScheduledWork,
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
	openBlockers(ticket: number): Promise<Prerequisite[]>;
	/** Whoever authorized the work, if they had the authority to. */
	authorization(ticket: number): Promise<{ authorizedBy: string } | undefined>;
	commentOnce(ticket: number, key: string, text: string): Promise<void>;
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
	/** What this run published for the ticket, even if it never said so. */
	publishedBy(
		ticket: number,
		runId: string,
	): Promise<{ pullRequest: number; head: string } | undefined>;
};

/** Starts work. Asking twice is harmless: a second run finds nothing to claim. */
export type Schedule = (ticket: number, work: ScheduledWork) => Promise<void>;

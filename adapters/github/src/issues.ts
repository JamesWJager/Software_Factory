import { createHash } from "node:crypto";
import { z } from "zod";
import type { Authorization } from "../../../packages/claims/src/index.js";
import {
	type Prerequisite,
	type TicketState,
	ticketStates,
} from "../../../packages/lifecycle/src/index.js";
import { writeAccess } from "./access.js";
import type { GitHubClient } from "./client.js";
import { commenter, commentSchema } from "./comments.js";
import { GitHubError } from "./http.js";
import { inert } from "./text.js";

const user = z.object({ login: z.string(), type: z.string() });
const issueSchema = z.object({
	id: z.number(),
	number: z.number(),
	title: z.string(),
	body: z.string().nullish(),
	state: z.enum(["open", "closed"]),
	state_reason: z.string().nullish(),
	user: user.nullish(),
	labels: z.array(z.object({ name: z.string() })),
	repository_url: z.string(),
	pull_request: z.unknown().optional(),
});
type Issue = z.infer<typeof issueSchema>;
/** Other events are kept only as far as their name. */
const eventSchema = z.object({
	id: z.number().optional(),
	event: z.string().optional(),
	created_at: z.iso.datetime().optional(),
	actor: user.nullish(),
	label: z.object({ name: z.string() }).optional(),
	/** Where another issue or a pull request mentions this one. */
	source: z
		.object({
			issue: z
				.object({
					pull_request: z
						.object({ merged_at: z.iso.datetime().nullish() })
						.nullish(),
				})
				.nullish(),
		})
		.nullish(),
	/** Set when a commit did it through its message. */
	commit_id: z.string().nullish(),
	/**
	 * Set when an App acted with a person's token. GitHub does not say so for
	 * other tokens of that person.
	 */
	performed_via_github_app: z
		.object({ id: z.number().nullish(), slug: z.string().nullish() })
		.nullish(),
});

/** The label by which someone with authority starts work on a ticket. */
export const authorizingLabel: TicketState = "ready-for-agent";

/** Changes with the words, so edits after authorization show. */
export const contentDigest = (title: string, body: string) =>
	createHash("sha256")
		.update(JSON.stringify([title, body]))
		.digest("hex");

const stateNames = Object.keys(ticketStates) as TicketState[];
const asState = (label: string) =>
	stateNames.find((state) => state === label.toLowerCase());
const isCompleted = (issue: Issue) =>
	issue.state === "closed" && issue.state_reason === "completed";

const statesOf = (issue: Issue) => [
	...new Set(issue.labels.flatMap((label) => asState(label.name) ?? [])),
];

/**
 * The parts of a text that list prerequisites: everything below a "Blocked by"
 * heading, or a "Blocked by" line with the lines or list that belong to it.
 */
function blockerSections(text: string) {
	const found: string[] = [];
	let kind: "none" | "heading" | "list" | "line" = "none";
	for (const line of text.split(/\r?\n/)) {
		const label =
			/^\s*(#{1,6}\s+)?(?:[-*+]\s+)?[*_]*blocked by\b[*_:\s]*(.*)$/i.exec(line);
		if (label) {
			const [, heading, rest = ""] = label;
			kind = heading ? "heading" : rest.trim() ? "line" : "list";
			found.push(rest);
			continue;
		}
		const item = /^\s*[-*+]\s/.test(line);
		const empty = !line.trim();
		if (
			/^\s*#{1,6}\s/.test(line) ||
			(kind === "line" && (item || empty)) ||
			(kind === "list" && !item && !empty)
		)
			kind = "none";
		if (kind !== "none") found.push(line);
	}
	return found.join("\n");
}

/** Names a ticket the way GitHub does, for example `acme/shop#7`. */
const nameOf = (repository: string, number: number | string) =>
	`${repository.toLowerCase()}#${number}`;

function writtenBlockers(issue: Issue, repository: string) {
	const reference =
		/(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|(?<![\w/.-])([\w.-]+\/[\w.-]+)?#)(\d+)\b/g;
	return [...blockerSections(issue.body ?? "").matchAll(reference)].map(
		([, linked, named, number = ""]) =>
			nameOf(linked ?? named ?? repository, number),
	);
}

/**
 * The last time that somebody added or removed a label, as GitHub recorded it.
 * `isIgnored` leaves out what some of them did.
 */
export async function lastLabeling(
	client: GitHubClient,
	number: number,
	name: string,
	isIgnored: (actor: z.infer<typeof user>) => boolean = () => false,
) {
	const events = await client.list(`/issues/${number}/timeline`, eventSchema);
	const index = events.findLastIndex(
		({ event, actor, label }) =>
			(event === "labeled" || event === "unlabeled") &&
			label?.name.toLowerCase() === name &&
			!(actor && isIgnored(actor)),
	);
	const found = events[index];
	return (
		found && {
			...found,
			/** Whether somebody closed it and opened it again since. */
			isReopened: events.slice(index).some(({ event }) => event === "reopened"),
		}
	);
}

/**
 * Who authorized work on an open ticket, if anyone with authority did. The label
 * alone proves nothing: issue forms and people without write access can set it.
 * An App that acts for a person counts only when the project names it. The
 * factory's own changes to the label are ignored, which `isOwn` recognizes.
 */
export function authorizationReader(
	client: GitHubClient,
	{
		isOwn,
		viaApps = [],
	}: {
		isOwn: (actor: z.infer<typeof user>) => boolean;
		viaApps?: number[] | undefined;
	},
) {
	const canWrite = writeAccess(client);
	return async (number: number): Promise<Authorization | undefined> => {
		const last = await lastLabeling(client, number, authorizingLabel, isOwn);
		const app = last?.performed_via_github_app;
		if (
			last?.event !== "labeled" ||
			last.actor?.type !== "User" ||
			(app && !viaApps.some((id) => id === app.id)) ||
			last.id === undefined ||
			last.created_at === undefined
		)
			return undefined;
		const { login } = last.actor;
		return (await canWrite(login))
			? {
					authorizedBy: login,
					// An App can change its name, but not its ID.
					...(app && { authorizedVia: `${app.slug ?? "App"} (${app.id})` }),
					grant: String(last.id),
					at: new Date(last.created_at),
				}
			: undefined;
	};
}

/**
 * GitHub Issues as the ticket tracker. Every change can be repeated safely, so
 * an interrupted one is finished by doing it again. `self` is the login of the
 * App whose token the client uses, such as `factory-engineering[bot]`. `viaApps`
 * are the IDs of the Apps that may pass on a person's authorization.
 */
export function issueTracker(
	client: GitHubClient,
	self: string,
	viaApps: number[] = [],
) {
	async function issue(number: number) {
		const found = await client.get(`/issues/${number}`, issueSchema);
		if (found.pull_request) throw Error(`#${number} is a pull request`);
		return found;
	}
	const own = (number: number) => nameOf(client.repository, number);
	const fullName = (found: Issue) =>
		nameOf(found.repository_url.split("/").slice(-2).join("/"), found.number);
	const canWrite = writeAccess(client);
	const authorized = authorizationReader(client, {
		isOwn: ({ login }) => login === self,
		viaApps,
	});
	const ignoring =
		(...kinds: GitHubError["kind"][]) =>
		(error: unknown) => {
			if (!(error instanceof GitHubError) || !kinds.includes(error.kind))
				throw error;
		};

	/** Open issues of this App with the same kind and a key in common. */
	async function opened({ kind, keys }: { kind: string; keys: string[] }) {
		if (![kind, ...keys].every((word) => /^\w+$/.test(word)))
			throw Error("Invalid ticket key");
		const start = RegExp(`^<!-- factory:${kind} ([\\w ]+) -->`);
		return (await client.list("/issues?state=open", issueSchema))
			.filter(
				(found) =>
					!found.pull_request &&
					found.user?.login === self &&
					start
						.exec(found.body ?? "")?.[1]
						?.split(" ")
						.some((key) => keys.includes(key)),
			)
			.map((found) => found.number)
			.sort((a, b) => a - b);
	}

	return {
		async read(number: number) {
			const found = await issue(number);
			const body = found.body ?? "";
			return {
				number,
				title: found.title,
				body,
				author: found.user?.login ?? "ghost",
				open: found.state === "open",
				completed: isCompleted(found),
				/** One in order. A change under way, or a person, can add another. */
				states: statesOf(found),
				contentDigest: contentDigest(found.title, body),
			};
		},

		/** Open tickets, which are the open issues that carry a state label. */
		async open(): Promise<number[]> {
			const issues = await client.list("/issues?state=open", issueSchema);
			return issues
				.filter((found) => !found.pull_request && statesOf(found).length)
				.map((found) => found.number);
		},

		/** Adds the new state before removing old ones, so one always remains. */
		async setState(number: number, state: TicketState) {
			const { labels } = await issue(number);
			const path = `/issues/${number}/labels`;
			if (!labels.some((label) => asState(label.name) === state))
				await client.send("POST", path, { labels: [state] }, z.unknown());
			for (const { name } of labels) {
				const other = asState(name);
				if (other === undefined || other === state) continue;
				await client
					.send(
						"DELETE",
						`${path}/${encodeURIComponent(name)}`,
						undefined,
						z.unknown(),
					)
					.catch(ignoring("not-found"));
			}
		},

		/**
		 * Prerequisites that still hold the ticket back. One that was closed
		 * without being completed, or that cannot be read, does too.
		 */
		async openBlockers(
			number: number,
			others: Prerequisite[] = [],
		): Promise<Prerequisite[]> {
			const path = `/issues/${number}/dependencies/blocked_by`;
			// GitHub answers 404 where dependencies are not available.
			const linked =
				(await client.list(path, issueSchema).catch(ignoring("not-found"))) ??
				[];
			const known = new Map(linked.map((b) => [fullName(b), isCompleted(b)]));
			const written = writtenBlockers(await issue(number), client.repository);
			const further = others.map((other) =>
				typeof other === "number" ? own(other) : other.toLowerCase(),
			);
			for (const name of [...written, ...further]) {
				if (known.has(name) || name === own(number)) continue;
				const [repository, reference] = name.split("#");
				const found =
					repository === client.repository.toLowerCase()
						? await client
								.get(`/issues/${reference}`, issueSchema)
								// The token for tickets cannot read a pull request.
								.catch(ignoring("not-found", "forbidden"))
						: undefined;
				known.set(name, found ? isCompleted(found) : false);
			}
			const tickets: number[] = [];
			const elsewhere: string[] = [];
			for (const [name, completed] of known) {
				const [repository, reference] = name.split("#");
				if (completed) continue;
				if (repository === client.repository.toLowerCase())
					tickets.push(Number(reference));
				else elsewhere.push(name);
			}
			return [...tickets.sort((a, b) => a - b), ...elsewhere.sort()];
		},

		async addBlocker(number: number, blocker: number) {
			if (number === blocker) throw Error(`#${number} cannot block itself`);
			const path = `/issues/${number}/dependencies/blocked_by`;
			const linked = await client.list(path, issueSchema);
			if (linked.some((other) => fullName(other) === own(blocker))) return;
			const { id } = await issue(blocker);
			await client.send("POST", path, { issue_id: id }, z.unknown());
		},

		async authorization(number: number): Promise<Authorization | undefined> {
			if ((await issue(number)).state !== "open") return undefined;
			return authorized(number);
		},

		commentOnce: commenter(client, self),

		/**
		 * Whether the reporter, or someone with write access, wrote after the
		 * App's last comment of this kind. Others cannot make the factory work.
		 */
		async hasReply(number: number, kind: string) {
			const path = `/issues/${number}/comments`;
			const comments = await client.list(path, commentSchema);
			const asked = comments.findLastIndex(
				({ user: author, body }) =>
					author?.login === self && body?.startsWith(`<!-- factory:${kind}-`),
			);
			if (asked < 0) return false;
			const people = new Set(
				comments
					.slice(asked + 1)
					.flatMap(({ user: author }) =>
						author?.type === "User" ? [author.login] : [],
					),
			);
			if (!people.size) return false;
			const reporter = (await issue(number)).user?.login;
			if (reporter && people.has(reporter)) return true;
			for (const login of people) if (await canWrite(login)) return true;
			return false;
		},

		async close(number: number) {
			const found = await issue(number);
			// GitHub ignores a new reason, and someone decided on the old one.
			if (found.state === "closed") return;
			await client.send(
				"PATCH",
				`/issues/${number}`,
				{ state: "closed", state_reason: "completed" },
				z.unknown(),
			);
		},

		/**
		 * Who closed an issue, if it is closed. A change can close issues through
		 * its words, so only a person who did it by hand counts.
		 */
		async closing(number: number) {
			const found = await issue(number).catch(ignoring("not-found"));
			if (!found) return "missing" as const;
			if (found.state === "open") return undefined;
			const events = await client.list(
				`/issues/${number}/timeline`,
				eventSchema,
			);
			const last = events.findLast(({ event }) => event === "closed");
			const closedAt = new Date(last?.created_at ?? 0).getTime();
			// GitHub does not say when a merge did it, only that they coincide.
			const isByMerge = events.some(({ source }) => {
				const mergedAt = source?.issue?.pull_request?.merged_at;
				return (
					mergedAt && Math.abs(closedAt - new Date(mergedAt).getTime()) < 60_000
				);
			});
			const isByHand =
				!isByMerge &&
				last?.actor?.type === "User" &&
				!last.performed_via_github_app &&
				!last.commit_id;
			const login = last?.actor?.login;
			return {
				id: String(last?.id ?? "unknown"),
				by:
					isByHand && login !== undefined && (await canWrite(login))
						? login
						: undefined,
			};
		},

		async reopen(number: number) {
			await client.send(
				"PATCH",
				`/issues/${number}`,
				{ state: "open" },
				z.unknown(),
			);
		},

		hasOpened: async (input: { kind: string; keys: string[] }) =>
			(await opened(input)).length > 0,

		async openOnce(input: {
			kind: string;
			keys: string[];
			title: string;
			body: string;
			isNotice?: true;
		}): Promise<{ number: number; isNew: boolean }> {
			const { kind, keys, title, body, isNotice } = input;
			const marker = `<!-- factory:${kind} ${keys.join(" ")} -->`;
			const [known] = await opened(input);
			if (known !== undefined) return { number: known, isNew: false };
			const initial: TicketState = "needs-triage";
			const { number } = await client.send(
				"POST",
				"/issues",
				{
					title: inert(title).slice(0, 200),
					body: `${marker}\n${inert(body)}`.slice(0, 60_000),
					// Only issues with a state are tickets.
					labels: isNotice ? [] : [initial],
				},
				z.object({ number: z.number() }),
			);
			// Whoever came first wins, so two processes never keep one each.
			const [first = number] = await opened(input);
			if (first >= number) return { number, isNew: true };
			await client.send(
				"PATCH",
				`/issues/${number}`,
				{ state: "closed", state_reason: "not_planned" },
				z.unknown(),
			);
			return { number: first, isNew: false };
		},
	};
}

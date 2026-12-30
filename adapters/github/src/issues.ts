import { createHash } from "node:crypto";
import { z } from "zod";
import {
	type TicketState,
	ticketStates,
} from "../../../packages/lifecycle/src/index.js";
import type { GitHubClient } from "./client.js";
import { GitHubError } from "./http.js";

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
	pull_request: z.unknown().optional(),
});
type Issue = z.infer<typeof issueSchema>;
const commentSchema = z.object({
	id: z.number(),
	body: z.string().nullish(),
	user: user.nullish(),
});
/** Other events are kept only as far as their name. */
const eventSchema = z.object({
	event: z.string().optional(),
	actor: user.nullish(),
	label: z.object({ name: z.string() }).optional(),
});
const permissionSchema = z.object({ role_name: z.string() });

/** The label by which someone with authority starts work on a ticket. */
const authorizingLabel: TicketState = "ready-for-agent";
/** Repository roles that may change code, and so may spend its budget. */
const trustedRoles = ["admin", "maintain", "write"];

const stateNames = Object.keys(ticketStates) as TicketState[];
const asState = (label: string) =>
	stateNames.find((state) => state === label.toLowerCase());
const isCompleted = (issue: Issue) =>
	issue.state === "closed" && issue.state_reason === "completed";

function readState(issue: Issue): TicketState | "conflicting" | undefined {
	const states = new Set(issue.labels.flatMap((l) => asState(l.name) ?? []));
	return states.size > 1 ? "conflicting" : [...states][0];
}

/** Tickets named in a "Blocked by" line or section of the text. */
function writtenBlockers(issue: Issue) {
	const [, section = ""] =
		/^[\s#*_]*blocked by\b[\s:*_]*([\s\S]*)/im.exec(issue.body ?? "") ?? [];
	const [references = ""] = section.split(/^#{1,6}\s|\n\s*\n/m);
	return [...references.matchAll(/(?<![\w/])#(\d+)\b/g)]
		.map((match) => Number(match[1]))
		.filter((number) => number !== issue.number);
}

/**
 * GitHub Issues as the ticket tracker. Every change can be repeated safely, so
 * an interrupted one is finished by doing it again. `self` is the login of the
 * App whose token the client uses, such as `factory-engineering[bot]`.
 */
export function issueTracker(client: GitHubClient, self: string) {
	async function issue(number: number) {
		const found = await client.get(`/issues/${number}`, issueSchema);
		if (found.pull_request) throw Error(`#${number} is a pull request`);
		return found;
	}
	const ignoring = (kind: GitHubError["kind"]) => (error: unknown) => {
		if (!(error instanceof GitHubError) || error.kind !== kind) throw error;
	};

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
				state: readState(found),
				/** Changes with the words, so edits after authorization show. */
				contentDigest: createHash("sha256")
					.update(JSON.stringify([found.title, body]))
					.digest("hex"),
			};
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
		async openBlockers(number: number): Promise<number[]> {
			const path = `/issues/${number}/dependencies/blocked_by`;
			// GitHub answers 404 where dependencies are not available.
			const linked =
				(await client.list(path, issueSchema).catch(ignoring("not-found"))) ??
				[];
			const known = new Map(linked.map((b) => [b.number, isCompleted(b)]));
			for (const reference of writtenBlockers(await issue(number)))
				if (!known.has(reference)) {
					const found = await client
						.get(`/issues/${reference}`, issueSchema)
						.catch(ignoring("not-found"));
					known.set(reference, found ? isCompleted(found) : false);
				}
			return [...known]
				.filter(([, completed]) => !completed)
				.map(([blocker]) => blocker)
				.sort((a, b) => a - b);
		},

		async addBlocker(number: number, blocker: number) {
			if (number === blocker) throw Error(`#${number} cannot block itself`);
			const path = `/issues/${number}/dependencies/blocked_by`;
			const linked = await client.list(path, issueSchema);
			if (linked.some((other) => other.number === blocker)) return;
			const { id } = await issue(blocker);
			await client.send("POST", path, { issue_id: id }, z.unknown());
		},

		/**
		 * Who authorized work on the ticket, if anyone with authority did. The
		 * label alone proves nothing: issue forms and people without write
		 * access can set it. The factory's own changes to it are ignored.
		 */
		async authorization(
			number: number,
		): Promise<{ authorizedBy: string } | undefined> {
			if ((await issue(number)).state !== "open") return undefined;
			const events = await client.list(
				`/issues/${number}/timeline`,
				eventSchema,
			);
			const last = events.findLast(
				({ event, actor, label }) =>
					(event === "labeled" || event === "unlabeled") &&
					label?.name.toLowerCase() === authorizingLabel &&
					actor?.login !== self,
			);
			if (last?.event !== "labeled" || last.actor?.type !== "User")
				return undefined;
			const { login } = last.actor;
			const { role_name } = await client.get(
				`/collaborators/${encodeURIComponent(login)}/permission`,
				permissionSchema,
			);
			return trustedRoles.includes(role_name)
				? { authorizedBy: login }
				: undefined;
		},

		/** Comments unless this App already did so under the same key. */
		async commentOnce(number: number, key: string, text: string) {
			if (!/^[\w.-]+$/.test(key)) throw Error("Invalid comment key");
			const marker = `<!-- factory:${key} -->`;
			const path = `/issues/${number}/comments`;
			const comments = await client.list(path, commentSchema);
			if (
				comments.some(
					({ user: author, body }) =>
						author?.login === self && body?.startsWith(marker),
				)
			)
				return;
			const body = `${marker}\n${text}`;
			await client.send("POST", path, { body }, z.unknown());
		},

		async close(number: number) {
			if (isCompleted(await issue(number))) return;
			await client.send(
				"PATCH",
				`/issues/${number}`,
				{ state: "closed", state_reason: "completed" },
				z.unknown(),
			);
		},
	};
}
export type TicketTracker = ReturnType<typeof issueTracker>;

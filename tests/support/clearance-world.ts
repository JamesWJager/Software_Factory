import { reviewing, setup } from "./factory-world.js";
import type { FakeGitHub } from "./fake-github.js";

const clearing = "skip-factory-review";
type User = { login: string; type: "User" | "Bot" };
const person = (by: string | User): User =>
	typeof by === "string" ? { login: by, type: "User" } : by;

/** A pull request that a person opened, in a project whose merge rule is on. */
export async function proposed(
	settings: object = reviewing,
	world = setup([], settings),
) {
	const { github } = world;
	const number = 50;
	const branch = "feature";
	const head = () => github.branch(branch) ?? "";
	const later = () => {
		github.now = new Date(github.now.getTime() + 60_000);
	};
	/** Somebody pushes another commit to a branch. */
	function push(to = branch, from = github.branch(to) ?? world.base) {
		later();
		const files = new Map(
			github.trees.get(github.commits.get(from)?.tree ?? ""),
		);
		files.set("notes.md", {
			mode: "100644",
			sha: github.addBlob(`${github.commits.size}\n`),
		});
		const { sha } = github.addCommit(github.addTree(files), [from], "By hand");
		github.refs.set(`refs/heads/${to}`, sha);
		later();
		return sha;
	}
	push();
	const pull = open(github, number, branch);
	/** What GitHub says about the pull request at this moment. */
	const described = (about = pull) => ({
		...structuredClone(about),
		head: {
			repo: { full_name: github.repository },
			...about.head,
			sha: github.branch(about.head.ref),
		},
		updated_at: github.now.toISOString(),
	});
	const event = (
		action: string,
		by: string | User,
		about = pull,
		before?: string,
	) =>
		world.workflow("pull_request_target", {
			action,
			before,
			repository: { full_name: github.repository },
			label: { name: clearing },
			sender: person(by),
			pull_request: described(about),
		});
	/** Adds or takes off the label, and gives the event that GitHub sends. */
	function labeling(
		by: string | User,
		{
			action = "labeled",
			viaApp,
			about = pull,
		}: {
			action?: "labeled" | "unlabeled";
			viaApp?: { id: number; slug: string };
			about?: typeof pull;
		} = {},
	) {
		github.label(about.number, clearing, person(by), action, viaApp);
		const sent = event(action, by, about);
		later();
		return sent;
	}
	return {
		...world,
		pull,
		head,
		push,
		later,
		labeling,
		label: async (...input: Parameters<typeof labeling>) =>
			world.run(labeling(...input)),
		/** Pushes a commit, and GitHub reports it. */
		pushed: async () => {
			const before = head();
			const sha = push();
			await world.run(event("synchronize", "owner", pull, before));
			return sha;
		},
		report: (action: string, about = pull) =>
			world.run(event(action, "owner", about)),
		open: (at: number, ref: string, user?: User) => open(github, at, ref, user),
		close: (about = pull) => {
			about.state = "closed";
			github.closedAt.set(about.number, github.now.toISOString());
		},
		/** Somebody opens a pull request again. It then gets what its branch has. */
		reopen: (about = pull) => {
			later();
			about.state = "open";
			github.timeline.get(about.number)?.push({
				event: "reopened",
				created_at: github.now.toISOString(),
			});
		},
		/** GitHub's log of the branches is out of reach. Only an event helps then. */
		withoutLog: () =>
			github.refuse("GET", "/activity", () => ({
				status: 403,
				headers: {},
				body: { message: "Resource not accessible by integration" },
			})),
		gate: (sha = head()) =>
			github.checkRuns.findLast(
				({ name, head_sha }) =>
					name === "Factory / merge-eligibility" && head_sha === sha,
			),
		labels: (about = pull) => about.labels?.map(({ name }) => name),
		comments: (about = pull.number) =>
			github.comments.get(about)?.map(({ body }) => body) ?? [],
	};
}

function open(
	github: FakeGitHub,
	number: number,
	ref: string,
	user: User = { login: "owner", type: "User" },
) {
	const pull = {
		number,
		title: "By hand",
		body: "",
		state: "open" as "open" | "closed",
		merged: false,
		merge_commit_sha: null,
		head: { ref, sha: github.branch(ref) },
		base: { ref: "main" },
		user,
		labels: [] as { name: string }[],
	};
	github.pulls.set(number, pull);
	return pull;
}

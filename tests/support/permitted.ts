import { type Purpose, purposes } from "../../adapters/github/src/auth.js";
import type { Transport } from "../../adapters/github/src/http.js";
import type { FakeGitHub } from "./fake-github.js";

const levels: Record<string, number> = { read: 1, write: 2 };

/** What GitHub wants for a request, as its answers and documentation say. */
function neededFor(github: FakeGitHub, method: string, path: string) {
	const level = method === "GET" ? "read" : "write";
	const [, area = "", subject = "", detail = ""] = path
		.replace(`/repos/${github.repository}`, "")
		.split(/[/?]/);
	if (path === "/graphql") return ["contents", "write"];
	if (area === "issues")
		// A pull request is an issue as well, but not for permissions.
		return [
			github.pulls.has(Number(subject)) ? "pull_requests" : "issues",
			level,
		];
	if (area === "pulls") return ["pull_requests", level];
	if (area === "check-runs" || detail === "check-runs")
		return ["checks", level];
	if (detail === "status") return ["statuses", level];
	if (["git", "compare", "commits", "dispatches"].includes(area))
		return ["contents", level];
	// Every App can read what a repository is and who may use it.
	if (["", "collaborators"].includes(area) && level === "read") return [];
	throw Error(`Nobody checked which permission ${method} ${path} needs`);
}

/** GitHub as a token for one purpose sees it. */
export function permitted(github: FakeGitHub, purpose: Purpose): Transport {
	const given: Record<string, string> = purposes[purpose].permissions;
	return async (request) => {
		const { method, path } = request;
		const [permission, level] = neededFor(github, method, path);
		const has = levels[given[permission ?? ""] ?? ""] ?? 0;
		if (permission && level && has < (levels[level] ?? 0))
			return {
				status: 403,
				headers: {},
				body: { message: "Resource not accessible by integration" },
			};
		return github.transport(request);
	};
}

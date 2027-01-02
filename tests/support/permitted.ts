import { type Purpose, purposes } from "../../adapters/github/src/auth.js";
import type {
	GitHubRequest,
	Transport,
} from "../../adapters/github/src/http.js";
import type { FakeGitHub } from "./fake-github.js";

const levels: Record<string, number> = { read: 1, write: 2 };

/**
 * What GitHub wants for a request, as its documentation says. For a pull request
 * under `/issues` it answered that way for comments, and the rest is assumed.
 */
function neededFor(github: FakeGitHub, { method, path, body }: GitHubRequest) {
	const level = method === "GET" ? "read" : "write";
	const [, area = "", subject = "", detail = ""] = path
		.replace(`/repos/${github.repository}`, "")
		.split(/[/?]/);
	if (path === "/graphql" && JSON.stringify(body).includes("updateRefs("))
		return ["contents", "write"];
	if (area === "issues") {
		// A pull request is an issue as well, but not for permissions.
		const number =
			subject === "comments"
				? github.comment(Number(detail))?.on
				: Number(subject);
		return [github.pulls.has(number ?? 0) ? "pull_requests" : "issues", level];
	}
	// Merging changes a branch, so GitHub asks for that permission.
	if (area === "pulls" && detail === "merge") return ["contents", level];
	if (area === "pulls") return ["pull_requests", level];
	if ([area, detail].some((part) => /^check-(runs|suites)$/.test(part ?? "")))
		return ["checks", level];
	if (detail === "status") return ["statuses", level];
	if (
		["git", "compare", "commits", "merges", "dispatches", "activity"].includes(
			area,
		)
	)
		return ["contents", level];
	if (area === "actions" && /^(organization-)?variables$/.test(subject))
		return ["actions_variables", level];
	// Every App can read what a repository is, its rules and who may use it.
	if (
		["", "collaborators", "rules", "rulesets"].includes(area) &&
		level === "read"
	)
		return [];
	throw Error(`Nobody checked which permission ${method} ${path} needs`);
}

/** GitHub as a token for one purpose sees it. */
export function permitted(github: FakeGitHub, purpose: Purpose): Transport {
	const given: Record<string, string> = purposes[purpose].permissions;
	return async (request) => {
		const [permission, level] = neededFor(github, request);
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

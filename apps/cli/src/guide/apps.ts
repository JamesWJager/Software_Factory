import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename } from "node:path";
import {
	type AppCheck,
	appPermissions,
	checkApp,
	isAppKey,
	missingPermissions,
} from "../../../../adapters/github/src/auth.js";
import { trustedEnvironment } from "../../../../packages/distribution/src/index.js";
import type { SettingName } from "../../../../packages/onboarding/src/index.js";
import { Secret } from "../../../../packages/secrets/src/index.js";
import type { Choices } from "./choices.js";
import { describeApp, type FoundApp, findApps } from "./found-apps.js";
import { cleanPath } from "./paths.js";
import { type Project, pages } from "./project.js";
import { hasSecret, saveSecret } from "./settings.js";
import type { Early, Problem, Walk } from "./walk.js";

export type AppRole = "engineering" | "review";
/** The guide names each App the same way everywhere, and says whose work it carries. */
const roles = {
	engineering: {
		label: "engineering App",
		an: "an engineering App",
		agents: "the agents that write code",
		setting: "engineering-app-id",
		suffix: "engineering",
		secret: "FACTORY_ENGINEERING_KEY",
		description:
			"Engineering App of the software factory, for the agents that write code",
		other: "review",
	},
	review: {
		label: "review App",
		an: "a review App",
		agents: "the agents that review code",
		setting: "review-app-id",
		suffix: "review",
		secret: "FACTORY_REVIEW_KEY",
		description:
			"Review App of the software factory, for the agents that review code",
		other: "engineering",
	},
} as const satisfies Record<
	AppRole,
	{ setting: SettingName; other: AppRole } & Record<string, string>
>;

const makeKey =
	'Scroll down to "Private keys" and press "Generate a private key". Your browser saves a file that ends in .pem.';

/** How GitHub's pages name the permissions the factory needs. */
const permissionNames: Record<string, string> = {
	checks: "Checks",
	contents: "Contents",
	issues: "Issues",
	pull_requests: "Pull requests",
	statuses: "Commit statuses",
};
const access = { read: "Read-only", write: "Read and write" };
const listed = (permissions: Record<string, "read" | "write">) =>
	Object.entries(permissions)
		.map(
			([name, level]) => `${permissionNames[name] ?? name}: ${access[level]}`,
		)
		.join(", ");

/** The form for a new App on GitHub, filled in as far as GitHub allows. */
export function newAppPage(project: Project, role: AppRole) {
	const { suffix, description } = roles[role];
	const { login } = project.owner;
	const query = new URLSearchParams({
		// Names are unique on all of GitHub, and hold 34 characters at most.
		name: `${login.slice(0, 33 - suffix.length)}-${suffix}`,
		description,
		url: `https://github.com/${project.repository}`,
		public: "false",
		webhook_active: "false",
		...appPermissions(role),
	});
	return `${pages(project).newApp}?${query}`;
}

/** Asks for an App ID, a number of the list, or a word for a new App. */
async function askAppId(
	walk: Walk,
	question: string,
	role: AppRole,
	files: KeyFiles,
	taken: number | undefined,
	offered: FoundApp[] = [],
): Promise<number | "enter" | "new"> {
	for (;;) {
		const answer = (await walk.ask(question)).trim();
		if (!answer) return "enter";
		if (/^new$/i.test(answer)) return "new";
		const early = files.take(answer);
		if (early === "taken")
			walk.done(
				`I have the key file ${files.name}, and use it in a moment. First this question`,
			);
		if (early !== "other") continue;
		const typed = Number(answer);
		// While there is a list, a short number can only mean a place in it.
		const isPlace = offered.length > 0 && /^\d{1,2}$/.test(answer);
		const id = isPlace ? offered[typed - 1]?.id : typed;
		if (id === undefined)
			walk.warn(
				`There is no number ${answer} in this list. An App ID is longer, such as 1234567.`,
			);
		else if (/^Iv/.test(answer))
			walk.warn(
				'That is the Client ID. The App ID is the number above it, next to "App ID".',
			);
		else if (!/^\d{1,12}$/.test(answer) || id === 0)
			walk.warn("An App ID is a number, such as 1234567.");
		else if (id === taken)
			walk.warn(
				`App ${id} is already your ${roles[roles[role].other].label}. This step needs another App, for ${roles[role].agents}, because GitHub lets no App approve its own pull request.`,
			);
		else return id;
	}
}

/** Lets somebody choose an App they have. Nothing means that they want a new one. */
async function chooseApp(
	walk: Walk,
	project: Project,
	role: AppRole,
	files: KeyFiles,
	{
		taken,
		current,
	}: { taken: number | undefined; current: number | undefined },
): Promise<number | undefined> {
	const { label, an } = roles[role];
	walk.say(
		`I'm looking for ${current ? `another ${label}` : an} in your other projects.`,
	);
	const found = await findApps(project, role, [taken, current]).catch(
		(error) => {
			const reason = error instanceof Error ? error.message : String(error);
			walk.warn(
				`That did not work, but you can go on without it. The reason: ${reason.replace(/\.$/, "")}.`,
			);
			return undefined;
		},
	);
	const offered = found?.apps ?? [];
	if (found && offered.length) {
		walk.say("Your other projects use:");
		walk.steps(offered.map(describeApp));
		if (found.more)
			walk.say(
				`There are ${found.more} more. To use one of those, type its App ID.`,
			);
		walk.say(
			"Projects that share an App hold the same key. If this project is sensitive, or if other people manage it, a new App is safer.",
		);
	} else if (found)
		walk.say(
			found.isComplete
				? "I found none there."
				: "I found none in the 500 repositories that changed last.",
		);
	if (!current) {
		walk.say(
			'This page lists the Apps you already have. The App ID is behind "Edit":',
		);
		walk.show(pages(project).apps);
	}
	const place = offered.length > 1 ? `1 to ${offered.length}` : "1";
	const pick = offered.length ? `${place} to use one from the list, ` : "";
	const question = current
		? `Press Enter to go on with App ${current} as your ${label}. To change it, type ${pick}the App ID of another one, or new to make one:`
		: offered.length
			? `Type ${place} to use ${offered.length > 1 ? "one of them" : "it"} as your ${label}, or press Enter to make a new one. For any other App, type its App ID:`
			: `If you already have ${an}, type its App ID. Otherwise press Enter, and we make one:`;
	const answer = await askAppId(walk, question, role, files, taken, offered);
	if (answer === "enter") return current;
	if (answer === "new") return undefined;
	if (offered.some(({ id }) => id === answer) && !files.name)
		walk.say(
			"GitHub shows nobody a saved key, so I need the key file of this App once more. If you no longer have it, make a new key. The old one keeps working in your other projects, so don't delete it.",
		);
	return answer;
}

/** A key file of GitHub, read into memory. What it holds is never shown. */
type KeyFile = { path: string; key: Secret };

/**
 * Takes the key file wherever somebody drags it in. A person who already has
 * it does not wait for the question.
 */
function keyFileReader(walk: Walk) {
	let file: KeyFile | undefined;
	const read = (typed: string): KeyFile | undefined => {
		const path = cleanPath(typed, walk.machine);
		if (!existsSync(path) || !statSync(path).isFile()) {
			// What was typed could be a part of a key, so it is not repeated.
			walk.warn(
				"There is no file at this path. Please drag the file in again.",
			);
			return undefined;
		}
		const text = statSync(path).size > 65_536 ? "" : readFileSync(path, "utf8");
		if (isAppKey(text)) return { path, key: new Secret(text) };
		walk.warn(
			"That file holds no key of an App. GitHub's file ends in .pem, and its name has the name of the App in it.",
		);
		return undefined;
	};
	const take: Early = (typed) => {
		if (/-----BEGIN|PRIVATE KEY/.test(typed)) {
			walk.warn(
				"That is the key itself. Please give me the file instead, so that the key does not stay on your screen.",
			);
			return "again";
		}
		// No other answer in this step has a slash or the ending of such a file.
		if (!/[\\/]|\.pem\b/i.test(typed)) return "other";
		const found = read(typed);
		if (!found) return "again";
		file = found;
		return "taken";
	};
	return {
		take,
		/** Hands out the file that is there, once. */
		use() {
			const found = file;
			file = undefined;
			return found;
		},
		get name() {
			return file && basename(file.path);
		},
	};
}
type KeyFiles = ReturnType<typeof keyFileReader>;

/** Gets the key file. `help` shows how to make one, and may be given the file. */
async function askKey(
	walk: Walk,
	role: AppRole,
	files: KeyFiles,
	help: () => Promise<unknown>,
): Promise<KeyFile> {
	for (;;) {
		const file = files.use();
		if (file) return file;
		const typed = await walk.ask(
			`Drag the .pem file of the ${roles[role].label} into this window, or press Enter to see how to get one:`,
		);
		if (!typed.trim()) await help();
		else if (files.take(typed) === "other")
			walk.warn("That is no path of a file. Please drag the file in.");
	}
}

/** What still keeps a signed-in App from doing its part. */
function problemOf(
	found: Exclude<AppCheck, { status: "wrong-key" | "unknown-app" }>,
	{ repository }: Project,
	{ role, appId, page }: { role: AppRole; appId: number; page: string },
): Problem | undefined {
	const { label, other } = roles[role];
	if (found.status === "suspended")
		return {
			text: `Your ${label}, App ${appId}, is suspended on ${repository}. End that on the page of its installation.`,
			page,
		};
	if (found.status !== "installed")
		return {
			text: `The key is right, but your ${label}, App ${appId}, is not installed on ${repository} yet.`,
			steps: [
				`Press "Edit" next to your ${label}, then "Install App" on the left. If another project uses it already, press the gear there.`,
				`Choose "Only select repositories" and pick ${repository}.`,
			],
			page,
		};
	const missing = missingPermissions(role, found.permissions);
	if (!Object.keys(missing).length) return undefined;
	const fitsOther = !Object.keys(missingPermissions(other, found.permissions))
		.length;
	return {
		text: `To be your ${label}, App ${appId} still needs these permissions: ${listed(missing)}.${
			fitsOther
				? ` It looks like your ${roles[other].label}. If you mixed them up, stop with Ctrl+C, start again and type the App ID of your ${label}.`
				: ""
		}`,
		steps: [
			`Press "Edit" next to your ${label}, then "Permissions & events" on the left.`,
			'Under "Repository permissions", set what is missing. Then save at the bottom.',
			'Press "Install App" on the left, then the gear, and accept the new permissions.',
		],
		page,
	};
}

/**
 * Tries the key until the App can do its part on this project. Nothing means
 * that there is no such App.
 */
async function verifyApp(
	walk: Walk,
	project: Project,
	target: { role: AppRole; appId: number; page: string },
	files: KeyFiles,
) {
	const { repository } = project;
	const { role, appId, page } = target;
	const { label, other } = roles[role];
	const help = async () => {
		walk.say("This is how to make a new key:");
		walk.steps([`Press "Edit" next to your ${label}.`, makeKey]);
		await walk.openPage(page, "This is the page", files.take);
	};
	let file = await askKey(walk, role, files, help);
	for (;;) {
		const found = await checkApp({
			transport: walk.machine.github,
			appId,
			privateKey: file.key,
			repository,
			now: walk.machine.now,
		});
		if (found.status === "unknown-app") return undefined;
		if (found.status === "wrong-key") {
			walk.warn(
				`GitHub does not accept this key for your ${label}, App ${appId}. It may belong to your ${roles[other].label}, or somebody deleted it. A wrong clock on this computer also causes this.`,
			);
			file = await askKey(walk, role, files, help);
			continue;
		}
		let problem = problemOf(found, project, target);
		if (!problem && found.status === "installed" && found.isEverywhere) {
			walk.warn(
				`${found.slug} is installed on all your repositories. Whoever gets hold of its key could then change every one of them.`,
			);
			if (await walk.confirm("Do you want to limit it? I recommend that."))
				problem = {
					text: "This is how to limit it.",
					steps: [
						`Press "Edit" next to your ${label}, then "Install App" on the left, then the gear.`,
						`Choose "Only select repositories", pick ${repository} and any other project that uses this App, and save.`,
					],
					page,
				};
		}
		if (!problem) {
			if (found.status === "installed")
				walk.done(
					`Signed in as ${found.slug}, your ${label}. It is installed on ${repository} and may do all it needs to`,
				);
			return file;
		}
		// Somebody may find out here that it is the wrong App's key.
		const isEarly =
			(await walk.explain(problem, files.take)) ||
			(await walk.pause(
				"Press Enter when that is done, and I'll look again.",
				files.take,
			));
		if (isEarly) file = files.use() ?? file;
	}
}

/** Creates or takes over one App, and saves its key where only the factory can use it. */
export async function connectApp(
	walk: Walk,
	project: Project,
	choices: Choices,
	role: AppRole,
): Promise<void> {
	const { setting, secret: usualName, other, label } = roles[role];
	const { apps } = pages(project);
	const identity = () => choices.config.identities[role];
	const secretName = () => identity()?.privateKeySecret ?? usualName;
	const otherId = choices.config.identities[other]?.appId;
	const known = identity()?.appId;
	const files = keyFileReader(walk);

	const hasKey = await hasSecret(project, trustedEnvironment, secretName());
	if (known && hasKey) {
		walk.done(`Your ${label} is App ${known}, and GitHub has a key for it`);
		walk.say(
			"GitHub shows nobody a saved key, so I can't look at it. If you stopped while you replaced it, please replace it again. The test at the end tries it.",
		);
		const isReplaced = await walk.orType(
			`Press Enter to keep both, or type replace for another ${label} or key:`,
			"replace",
			files.take,
		);
		if (!isReplaced) return;
	}

	let appId = await chooseApp(walk, project, role, files, {
		taken: otherId,
		current: known,
	});
	const isNew = appId === undefined;
	if (isNew) {
		walk.say("GitHub has a form for this, and I fill it in. On that page:");
		walk.steps([
			`If GitHub says the name is taken, choose another one. Keep the word ${role} in it, so that you can tell your two Apps apart.`,
			'Leave everything else as it is, and press "Create GitHub App" at the bottom.',
			'On the page that follows, copy the number next to "App ID".',
		]);
		if (project.owner.isOrganization)
			walk.say(
				`Only an owner of ${project.owner.login}, or somebody they let manage its Apps, can create one. If GitHub shows you no form, ask one of them.`,
			);
		await walk.openPage(newAppPage(project, role), "The form", files.take);
	}
	while (appId === undefined) {
		const question = `Type the App ID of the ${label}:`;
		const answer = await askAppId(walk, question, role, files, otherId);
		if (typeof answer === "number") appId = answer;
	}
	const answers = { [setting]: String(appId) };
	// A saved key belongs to the App before, until the new one takes its place.
	if (!hasKey) await choices.set(answers);
	// The page of a new App is still open. Whoever has the file needs no steps.
	if (isNew && !files.name) {
		walk.say("Now two more things, on the same page:");
		walk.steps([
			makeKey,
			`Press "Install App" on the left, then "Install". Choose "Only select repositories", pick ${project.repository} and press "Install".`,
		]);
	}
	const file = await verifyApp(
		walk,
		project,
		{ role, appId, page: apps },
		files,
	);
	if (!file) {
		walk.warn(
			`GitHub knows no App ${appId}. Somebody may have deleted it, or the number is wrong. Please choose again.`,
		);
		return connectApp(walk, project, choices, role);
	}
	const { path, key } = file;
	// Somebody who has to edit a file may take a while, so that comes first.
	if (choices.isOwn()) await choices.set(answers);
	await saveSecret(walk, project, {
		environment: trustedEnvironment,
		name: secretName(),
		value: key,
	});
	await choices.set(answers);
	walk.say(
		`Nobody needs the file any more. You can always make a new key on the page of the ${label}.`,
	);
	if (await walk.confirm(`Should I delete ${path}?`)) {
		rmSync(path);
		walk.done("Deleted");
	}
}

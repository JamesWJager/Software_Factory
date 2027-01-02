import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename } from "node:path";
import {
	type AppCheck,
	appPermissions,
	checkApp,
	isAppKey,
	missingPermissions,
	namedPermissions,
} from "../../../../adapters/github/src/auth.js";
import { trustedEnvironment } from "../../../../packages/distribution/src/index.js";
import type { SettingName } from "../../../../packages/onboarding/src/index.js";
import { Secret } from "../../../../packages/secrets/src/index.js";
import type { Choices } from "./choices.js";
import { describeApp, findApps } from "./found-apps.js";
import { cleanPath } from "./paths.js";
import { type AppNeeds, installSteps, permissionSteps } from "./permissions.js";
import { type Project, pages } from "./project.js";
import { hasSecret, saveSecret } from "./settings.js";
import type { Problem, Walk } from "./walk.js";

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

/** Asks for an App ID. Enter alone gives nothing. */
async function askAppId(
	walk: Walk,
	role: AppRole,
	files: KeyFiles,
	taken: number | undefined,
	hint: string,
): Promise<number | undefined> {
	const { label, agents, other } = roles[role];
	for (;;) {
		const answer = (
			await walk.ask(`What is the App ID of the ${label}?`, hint)
		).trim();
		if (!answer) return undefined;
		const early = files.take(answer);
		if (early === "taken")
			walk.done(
				`I have the key file ${files.name}, and use it in a moment. First this question`,
			);
		if (early !== "other") continue;
		const id = Number(answer);
		if (/^Iv/.test(answer))
			walk.warn(
				'That is the Client ID. The App ID is the number above it, next to "App ID".',
			);
		else if (!/^\d{1,12}$/.test(answer) || id === 0)
			walk.warn("An App ID is a number, such as 1234567.");
		else if (id === taken)
			walk.warn(
				`App ${id} is already your ${roles[other].label}. This step needs another App, for ${agents}, because GitHub lets no App approve its own pull request.`,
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
		gone,
	}: Record<"taken" | "current" | "gone", number | undefined>,
): Promise<number | undefined> {
	const { label, an } = roles[role];
	walk.say(
		`I'm looking for ${current ? `another ${label}` : an} in your other projects.`,
	);
	const found = await findApps(project, role, [taken, current, gone]).catch(
		(error) => {
			const reason = error instanceof Error ? error.message : String(error);
			walk.warn(
				`That did not work, but you can go on without it. The reason: ${reason.replace(/\.$/, "")}.`,
			);
			return undefined;
		},
	);
	const offered = found?.apps ?? [];
	if (offered.length)
		walk.say(
			`Your other projects have one, and you can use it here as well. Projects that share an App hold the same key. If this project is sensitive, or if other people manage it, a new App is safer.${
				found?.more
					? ` There are ${found.more} more than the list shows. To use one of those, choose "Use another App that I have".`
					: ""
			}`,
		);
	else if (found)
		walk.say(
			found.isComplete
				? "I found none there."
				: "I found none in the 500 repositories that changed last.",
		);
	for (;;) {
		const answer = await walk.choose<number | "new" | "other">(
			`Which App should be your ${label}?`,
			[
				...(current
					? [
							{
								label: `Go on with App ${current}`,
								about: "You chose this one before.",
								does: current,
							},
						]
					: []),
				{
					label: "Make a new one",
					about:
						"The usual way for a first project. I open GitHub's form, filled in, and say what to do there.",
					does: "new",
				},
				...offered.map((app) => ({
					label: describeApp(app),
					about: "I ask for its key file next.",
					does: app.id,
				})),
				{
					label: "Use another App that I have",
					about: "I ask for its App ID, and say where you find it.",
					does: "other",
				},
			],
		);
		if (answer === "new") return undefined;
		if (answer !== "other") {
			if (answer !== current && !files.name)
				walk.say(
					"GitHub shows nobody a saved key, so I need the key file of this App once more. If you no longer have it, make a new key. The old one keeps working in your other projects, so don't delete it.",
				);
			return answer;
		}
		walk.say(
			'This page lists your Apps. Press "Edit" beside the one you want, and you see its App ID:',
		);
		walk.show(pages(project).apps);
		const id = await askAppId(
			walk,
			role,
			files,
			taken,
			"Type the number, such as 1234567. Or press only Enter to go back to the list.",
		);
		if (id !== undefined) return id;
	}
}

/** A key file of GitHub, read into memory. What it holds is never shown. */
type KeyFile = { path: string; key: Secret };

/**
 * Takes the key file wherever somebody drags it in. A person who already has
 * it does not wait for the question: "taken" goes on with it, "again" has said
 * what is wrong, and "other" is no file.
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
	const take = (typed: string): "taken" | "again" | "other" => {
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
			`Where is the key file of the ${roles[role].label}?`,
			"Drag the .pem file into this window, then press Enter. Or press only Enter, and I show how to get one.",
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
	if (found.status !== "installed")
		return {
			text:
				found.status === "suspended"
					? `The key is right, but your ${label}, App ${appId}, is suspended on ${repository}.`
					: `The key is right, but your ${label}, App ${appId}, is not installed on ${repository} yet.`,
			steps: installSteps(
				appId,
				repository,
				found.status === "suspended" ? "suspended" : "not installed",
			),
			page,
		};
	const missing = missingPermissions(role, found.permissions);
	if (!Object.keys(missing).length) return undefined;
	const fitsOther = !Object.keys(missingPermissions(other, found.permissions))
		.length;
	const named = namedPermissions(missing);
	return {
		text: `To be your ${label}, App ${appId} still needs these permissions: ${named}.${
			fitsOther
				? ` It looks like your ${roles[other].label}. If you mixed them up, stop with Ctrl+C, start again and choose the right App.`
				: ""
		}`,
		steps: permissionSteps(appId, named),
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
		walk.say("This is how you get a new key file:");
		await walk.handOver(
			{ steps: [`Press "Edit" next to your ${label}.`, makeKey], page },
			{
				done: {
					label: "I have the key file",
					about: "I ask for it next.",
				},
			},
		);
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
			if (
				await walk.confirm("Do you want to limit it? I recommend that.", {
					yes: "show me how",
					no: "leave it on all repositories, and go on",
				})
			)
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
		walk.warn(problem.text);
		const answer = await walk.handOver(problem, {
			others: [
				{
					label: "Use another key file",
					about: "For when you gave me the key of the wrong App.",
					does: "key",
				},
			],
		});
		if (answer === "key") file = await askKey(walk, role, files, help);
	}
}

/** Creates or takes over one App, and saves its key where only the factory can use it. */
export async function connectApp(
	walk: Walk,
	project: Project,
	choices: Choices,
	role: AppRole,
	/** Permissions that this App may not have yet. */
	need: AppNeeds[AppRole],
	/** An App ID that turned out to belong to no App. */
	gone?: number,
): Promise<void> {
	const { setting, secret: usualName, other, label } = roles[role];
	const { apps } = pages(project);
	const identity = () => choices.config.identities[role];
	const secretName = () => identity()?.privateKeySecret ?? usualName;
	const otherId = choices.config.identities[other]?.appId;
	const known = identity()?.appId;
	const files = keyFileReader(walk);

	const hasKey = await hasSecret(project, trustedEnvironment, secretName());
	/** Nothing until somebody chose one, and then nothing for a new one. */
	let isSame = false;
	if (known && hasKey) {
		walk.done(`Your ${label} is App ${known}, and GitHub has a key for it`);
		const replace = {
			label: "Replace the App or its key",
			about:
				"For another App, for a key that somebody deleted, or if you stopped in the middle of replacing it.",
			does: "replace",
		} as const;
		if (need) {
			const named = namedPermissions(need.permissions);
			walk.warn(
				`App ${known} needs this, and may not have it yet: ${named}. ${need.why} So look at it now, before anything in your project changes.`,
			);
			const answer = await walk.handOver(
				{ steps: permissionSteps(known, named), page: apps },
				{
					done: {
						label: "I have done it in both places. Go on",
						about:
							"I can't check that from here, because GitHub shows it only to the App itself. If one place is missing, the test in step 7 fails.",
					},
					others: [
						{
							label: "Check it now with the App's key file",
							about:
								"The sure way. I look what the App may do, and then save this key on GitHub in place of the one there. You need its .pem file, or make a new key.",
							does: "check",
						},
						replace,
					],
					isUnseen: true,
				},
			);
			if (answer === "done") return;
			isSame = answer === "check";
		} else {
			const answer = await walk.choose("Do you want to keep this App?", [
				{
					label: "Keep the App and its key",
					about:
						"GitHub shows nobody a saved key, so I can't look at it. The test in step 7 tries it.",
					does: "keep",
				},
				replace,
			]);
			if (answer === "keep") {
				walk.say(
					`I found no sign that the App lacks a permission, but only its page shows them all. It needs: ${namedPermissions(appPermissions(role))}. To compare them, press "Edit" beside the App here:`,
				);
				walk.show(apps);
				return;
			}
		}
	}

	let appId = isSame
		? known
		: await chooseApp(walk, project, role, files, {
				taken: otherId,
				current: known === gone ? undefined : known,
				gone,
			});
	const isNew = appId === undefined;
	if (isNew) {
		if (project.owner.isOrganization)
			walk.say(
				`Only an owner of ${project.owner.login}, or somebody they let manage its Apps, can create one. If GitHub shows you no form, ask one of them.`,
			);
		walk.say("GitHub has a form for this, and I have filled it in.");
		await walk.handOver(
			{
				steps: [
					`If GitHub says the name is taken, choose another one. Keep the word ${role} in it, so that you can tell your two Apps apart.`,
					'Leave everything else as it is, and press "Create GitHub App" at the bottom.',
					'On the page that follows, copy the number next to "App ID". Leave that page open.',
				],
				page: newAppPage(project, role),
			},
			{
				done: {
					label: "I have created the App",
					about: "I ask for its App ID next.",
				},
			},
		);
	}
	while (appId === undefined)
		appId = await askAppId(
			walk,
			role,
			files,
			otherId,
			'Type the number next to "App ID" on its page, such as 1234567.',
		);
	const answers = { [setting]: String(appId) };
	// A saved key belongs to the App before, until the new one takes its place.
	if (!hasKey) await choices.set(answers);
	// The page of a new App is still open. Whoever has the file needs no steps.
	if (isNew && !files.name) {
		walk.say("Now two more things, on the page that is still open:");
		walk.explain({
			place: "on the page of your new App",
			steps: [
				makeKey,
				`Press "Install App" on the left, then "Install". Choose "Only select repositories", pick ${project.repository} and press "Install".`,
			],
		});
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
		return connectApp(walk, project, choices, role, undefined, appId);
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
	if (
		await walk.confirm(`Should I delete ${path}?`, {
			yes: "delete the key file from this computer. GitHub has the key now",
			no: "leave the file where it is",
		})
	) {
		rmSync(path);
		walk.done("Deleted");
	}
}

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { z } from "zod";

const packageManifest = z.object({
	packageManager: z.string().optional(),
	dependencies: z.record(z.string(), z.string()).optional(),
	devDependencies: z.record(z.string(), z.string()).optional(),
	scripts: z.record(z.string(), z.string()).optional(),
	workspaces: z
		.union([
			z.array(z.string().min(1)),
			z.object({ packages: z.array(z.string().min(1)) }),
		])
		.optional(),
});

const nodeTechnologies: Record<string, string> = {
	next: "nextjs",
	react: "react",
	"@nestjs/core": "nestjs",
	"@angular/core": "angular",
	vue: "vue",
	svelte: "svelte",
	express: "express",
	typescript: "typescript",
	vitest: "vitest",
	jest: "jest",
	"@playwright/test": "playwright",
	nx: "nx",
};

/** Technologies a Node manifest can show the presence or absence of. */
export const detectableTechnologies = Object.values(nodeTechnologies);

export const unreadableManifest = "Invalid or unreadable manifest";

const lockManagers: Record<string, string> = {
	"pnpm-lock.yaml": "pnpm",
	"package-lock.json": "npm",
	"npm-shrinkwrap.json": "npm",
	"yarn.lock": "yarn",
	"bun.lock": "bun",
	"bun.lockb": "bun",
};

const ignored = new Set([
	"node_modules",
	"dist",
	"build",
	"coverage",
	"vendor",
	"target",
]);
function filesUnder(root: string, directory = ""): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(join(root, directory), {
		withFileTypes: true,
	})) {
		const path = posix.join(directory, entry.name);
		if (
			entry.isDirectory() &&
			!ignored.has(entry.name) &&
			(!entry.name.startsWith(".") || path === ".github")
		) {
			files.push(...filesUnder(root, path));
		} else if (entry.isFile()) files.push(path);
	}
	return files.sort();
}

function evidenceList(map: Map<string, Set<string>>) {
	return [...map.keys()]
		.sort()
		.map((name) => ({ name, evidence: [...(map.get(name) ?? [])].sort() }));
}
function add(map: Map<string, Set<string>>, name: string, path: string) {
	const paths = map.get(name) ?? new Set<string>();
	paths.add(path);
	map.set(name, paths);
}

function declaredNodeManager(value: string | undefined) {
	return /^(npm|pnpm|yarn|bun)@[^\s@]+$/.exec(value ?? "")?.[1];
}

// Only infer from dependency declarations or explicit test configuration, not
// arbitrary project names, descriptions, or comments.
function pythonTechnologies(content: string, manifest: string): Set<string> {
	const known = new Set(["django", "fastapi", "flask", "pytest"]);
	const found = new Set<string>();
	const addDependency = (value: string) => {
		const name = /^[ \t]*(django|fastapi|flask|pytest)(?=[ \t<=>!~[;]|$)/i
			.exec(value)?.[1]
			?.toLowerCase();
		if (name && known.has(name)) found.add(name);
	};
	let section = "";
	let array = false;
	for (const raw of content.split(/\r?\n/)) {
		const line = (raw.split("#", 1)[0] ?? "").trim();
		if (!line || line.startsWith("#")) continue;
		if (manifest === "requirements.txt") {
			addDependency(line.split("#", 1)[0] ?? "");
			continue;
		}
		const header = /^\[([^\]]+)\]$/.exec(line)?.[1];
		if (header) {
			section = header;
			array = false;
			if (/^tool\.pytest(?:\.|$)/.test(section)) found.add("pytest");
			continue;
		}
		if (
			[
				"packages",
				"dev-packages",
				"tool.poetry.dependencies",
				"tool.poetry.dev-dependencies",
			].includes(section)
		) {
			const name = /^([a-zA-Z0-9_-]+)[ \t]*=/.exec(line)?.[1]?.toLowerCase();
			if (name && known.has(name)) found.add(name);
		}
		if (
			(section === "project" && /^dependencies[ \t]*=[ \t]*\[/.test(line)) ||
			(section === "project.optional-dependencies" &&
				/^[a-zA-Z0-9_-]+[ \t]*=[ \t]*\[/.test(line))
		)
			array = true;
		if (array) {
			const values = line;
			for (const match of values.matchAll(/["']([^"']+)["']/g))
				addDependency(match[1] ?? "");
			if (values.endsWith("]")) array = false;
		}
	}
	return found;
}

function xmlTags(content: string): string[] {
	const parts: string[] = [];
	let offset = 0;
	while (offset < content.length) {
		const start = content.indexOf("<!--", offset);
		if (start === -1) {
			parts.push(content.slice(offset));
			break;
		}
		parts.push(content.slice(offset, start));
		const end = content.indexOf("-->", start + 4);
		if (end === -1) throw Error("Unterminated XML comment");
		offset = end + 3;
	}
	return parts.join("").match(/<[^<>]*>/g) ?? [];
}

export function discoverRepository(root: string) {
	const files = filesUnder(root);
	const technologies = new Map<string, Set<string>>();
	const managers = new Map<string, Set<string>>();
	const manifests: string[] = [];
	const workspaceEvidence: string[] = [];
	const packageData = new Map<string, z.infer<typeof packageManifest>>();
	const managersByDirectory = new Map<string, Set<string>>();
	const testCommands: {
		directory: string;
		command: string;
		evidence: string;
	}[] = [];
	const unknowns: { path: string; reason: string }[] = [];
	const read = (path: string) => {
		if (statSync(join(root, path)).size > 1024 * 1024)
			throw Error("Manifest too large");
		return readFileSync(join(root, path), "utf8");
	};
	for (const path of files) {
		const name = posix.basename(path);
		const directory = posix.dirname(path);
		const manager = lockManagers[name];
		if (Object.hasOwn(lockManagers, name) && manager) {
			add(managers, manager, path);
			add(managersByDirectory, directory, manager);
		}
		if (name === "pnpm-workspace.yaml") {
			workspaceEvidence.push(path);
			add(managers, "pnpm", path);
			add(managersByDirectory, directory, "pnpm");
		}
		if (name !== "package.json") {
			if (
				name === "requirements.txt" ||
				name === "pyproject.toml" ||
				name === "Pipfile"
			) {
				manifests.push(path);
				add(technologies, "python", path);
				if (name !== "pyproject.toml")
					add(managers, name === "Pipfile" ? "pipenv" : "pip", path);
				try {
					const content = read(path);
					for (const technology of pythonTechnologies(content, name))
						add(technologies, technology, path);
					if (
						technologies.get("pytest")?.has(path) &&
						!testCommands.some(
							(test) =>
								test.directory === directory &&
								test.command === "python -m pytest",
						)
					) {
						testCommands.push({
							directory,
							command: "python -m pytest",
							evidence: path,
						});
					}
				} catch {
					unknowns.push({ path, reason: unreadableManifest });
				}
			} else if (/\.(?:cs|fs|vb)proj$/.test(name)) {
				manifests.push(path);
				add(technologies, "dotnet", path);
				add(managers, "nuget", path);
				try {
					const tags = xmlTags(read(path));
					if (
						tags.some((tag) =>
							/\bSdk\s*=\s*["']Microsoft\.NET\.Sdk\.Web["']|^<(?:PackageReference|FrameworkReference)\b[^>]*\b(?:Include|Update)\s*=\s*["']Microsoft\.AspNetCore(?:\.[^"']+)?["']/.test(
								tag,
							),
						)
					)
						add(technologies, "aspnet", path);
					if (
						tags.some((tag) =>
							/^<PackageReference\b[^>]*\b(?:Include|Update)\s*=\s*["']Microsoft\.NET\.Test\.Sdk["']/.test(
								tag,
							),
						) &&
						/^[a-zA-Z0-9_.-]+$/.test(name) &&
						!name.startsWith("-")
					) {
						testCommands.push({
							directory,
							command: `dotnet test ${name}`,
							evidence: path,
						});
					}
				} catch {
					unknowns.push({ path, reason: unreadableManifest });
				}
			} else {
				const other = {
					"go.mod": ["go", "go"],
					"Cargo.toml": ["rust", "cargo"],
					"pom.xml": ["java", "maven"],
					"build.gradle": ["jvm", "gradle"],
					"build.gradle.kts": ["jvm", "gradle"],
					Gemfile: ["ruby", "bundler"],
					"composer.json": ["php", "composer"],
				} as const;
				if (Object.hasOwn(other, name)) {
					const [technology, packageManager] =
						other[name as keyof typeof other];
					manifests.push(path);
					add(technologies, technology, path);
					add(managers, packageManager, path);
				}
			}
			continue;
		}
		manifests.push(path);
		add(technologies, "nodejs", path);
		try {
			const data = packageManifest.parse(JSON.parse(read(path)));
			packageData.set(path, data);
			if (data.workspaces) workspaceEvidence.push(path);
			const declared = declaredNodeManager(data.packageManager);
			if (declared) {
				add(managers, declared, path);
				add(managersByDirectory, directory, declared);
			}
		} catch {
			unknowns.push({ path, reason: unreadableManifest });
		}
	}
	for (const [path, data] of packageData) {
		let recognized = false;
		for (const dependency of Object.keys({
			...data.dependencies,
			...data.devDependencies,
		})) {
			const technology = nodeTechnologies[dependency];
			if (Object.hasOwn(nodeTechnologies, dependency) && technology) {
				recognized = true;
				add(technologies, technology, path);
			}
		}
		if (
			!recognized &&
			!data.workspaces &&
			Object.keys(data.dependencies ?? {}).length > 0
		) {
			unknowns.push({ path, reason: "No recognized framework or tooling" });
		}
		const directory = posix.dirname(path);
		let parent = directory;
		while (!managersByDirectory.has(parent) && parent !== ".")
			parent = posix.dirname(parent);
		const candidates = [...(managersByDirectory.get(parent) ?? [])].sort();
		const declared = declaredNodeManager(data.packageManager);
		if (data.packageManager !== undefined && !declared) {
			unknowns.push({ path, reason: "Unsupported or invalid package manager" });
			continue;
		}
		if (!declared && candidates.length > 1) {
			unknowns.push({ path, reason: "Ambiguous package manager" });
			continue;
		}
		const runner = declared ?? candidates[0] ?? "npm";
		for (const script of Object.keys(data.scripts ?? {}).sort()) {
			if (/^test(?::[a-zA-Z0-9_-]+)*$/.test(script)) {
				testCommands.push({
					directory,
					command: `${runner} run ${script}`,
					evidence: path,
				});
			}
		}
	}

	if (manifests.length === 0)
		unknowns.push({ path: ".", reason: "No recognized manifests" });
	return {
		technologies: evidenceList(technologies),
		packageManagers: evidenceList(managers),
		manifests,
		workspaceEvidence: workspaceEvidence.sort(),
		testCommands: testCommands.sort((a, b) =>
			a.evidence < b.evidence ? -1 : a.evidence > b.evidence ? 1 : 0,
		),
		ciWorkflows: files.filter(
			(file) =>
				/^\.github\/workflows\/[^/]+\.ya?ml$/.test(file) ||
				[".gitlab-ci.yml", "azure-pipelines.yml", "Jenkinsfile"].includes(file),
		),
		unknowns: unknowns.sort((a, b) =>
			a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
		),
	};
}

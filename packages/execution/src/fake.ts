import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExecutionProvider, ProviderResult } from "./contract.js";

export type FakeStep =
	| {
			fail:
				| "outage"
				| "rate-limited"
				| "misconfigured"
				| "no-credential"
				| "crash"
				| "hang";
	  }
	| {
			/** New contents by path, or null to delete the file. */
			edit?: Record<string, string | null>;
			output: unknown;
			usage: Extract<ProviderResult, { status: "completed" }>["usage"];
	  };

/**
 * Stands in for a model. Each run takes the next step, so a test or simulation
 * decides exactly what happens and in which order.
 */
export function fakeProvider(steps: readonly FakeStep[]): ExecutionProvider {
	const left = [...steps];
	return {
		id: "fake",
		async run(_request, { directory, signal }) {
			const step = left.shift();
			if (!step) throw Error("The fake provider has no step left");
			if ("fail" in step) {
				if (step.fail === "hang")
					return new Promise((_resolve, reject) =>
						signal.addEventListener("abort", () => reject(signal.reason)),
					);
				const kind = step.fail === "crash" ? "crashed" : step.fail;
				return { status: "failed", kind, usage: "unknown" };
			}
			for (const [path, content] of Object.entries(step.edit ?? {})) {
				const target = join(directory, path);
				if (content === null) rmSync(target);
				else {
					mkdirSync(dirname(target), { recursive: true });
					writeFileSync(target, content);
				}
			}
			const { output, usage } = step;
			return { status: "completed", output, usage };
		},
	};
}

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getPublicWorkspacePackages } from "../../../scripts/release-packages.mjs";

const codingAgentName = "@earendil-works/pi-coding-agent";
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const outputDirectory = process.argv[2];
if (!outputDirectory || process.argv.length !== 3) {
	throw new Error("Usage: node packages/evals/docker/install-runtime.mjs <output-directory>");
}

const evalPackage = JSON.parse(readFileSync(join(repositoryRoot, "packages/evals/package.json"), "utf8"));

// Pack every public workspace package. `pnpm pack` replaces `workspace:*` with the packed version.
const tarballDirectory = join(outputDirectory, "artifacts");
mkdirSync(tarballDirectory, { recursive: true });
const tarballs = {};
for (const pkg of getPublicWorkspacePackages(join(repositoryRoot, "packages"))) {
	const output = execFileSync("pnpm", ["pack", "--json", "--pack-destination", tarballDirectory], {
		cwd: pkg.directory,
		encoding: "utf8",
		stdio: ["inherit", "pipe", "inherit"],
	});
	tarballs[pkg.name] = `file:${JSON.parse(output).filename}`;
}
const artifactNames = new Set(Object.keys(tarballs));
const evaluatorDependencies = Object.entries(evalPackage.devDependencies).filter(([name]) => !artifactNames.has(name));

// Install the coding agent as an npm user would. The overrides make its internal Pi dependencies come from the
// tarballs above rather than the registry.
const installDirectory = join(outputDirectory, "install");
mkdirSync(installDirectory, { recursive: true });
writeFileSync(
	join(installDirectory, "package.json"),
	`${JSON.stringify({ private: true, type: "module", dependencies: { [codingAgentName]: tarballs[codingAgentName] }, overrides: tarballs }, null, "\t")}\n`,
);
execFileSync("npm", ["install", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"], {
	cwd: installDirectory,
	stdio: "inherit",
});
execFileSync(
	"npm",
	[
		"install",
		"--ignore-scripts",
		"--omit=dev",
		"--no-audit",
		"--no-fund",
		"--no-save",
		...evaluatorDependencies.map(([name, version]) => `${name}@${version}`),
	],
	{ cwd: installDirectory, stdio: "inherit" },
);

for (const packageName of artifactNames) {
	if (packageName === codingAgentName) continue;
	const packageDirectory = join(installDirectory, "node_modules", ...packageName.split("/"));
	if (!existsSync(packageDirectory)) continue;
	for (const entry of readdirSync(packageDirectory, { withFileTypes: true })) {
		if (
			(entry.isDirectory() && ["docs", "examples", "src", "test", "tests"].includes(entry.name)) ||
			(entry.isFile() && /^(?:readme|changelog)(?:\..+)?$/i.test(entry.name))
		) {
			rmSync(join(packageDirectory, entry.name), { force: true, recursive: true });
		}
	}
}

const runtimeRoot = join(outputDirectory, "root");
const runtimeEvalRoot = join(runtimeRoot, "packages/evals");
mkdirSync(join(runtimeEvalRoot, "docker"), { recursive: true });
for (const file of ["package.json", "vitest.base.ts"]) {
	cpSync(join(repositoryRoot, file), join(runtimeRoot, file));
}
for (const file of ["package.json", "vitest.evals.config.ts"]) {
	cpSync(join(repositoryRoot, "packages/evals", file), join(runtimeEvalRoot, file));
}
for (const directory of ["src", "evals"]) {
	cpSync(join(repositoryRoot, "packages/evals", directory), join(runtimeEvalRoot, directory), { recursive: true });
}
cpSync(
	join(repositoryRoot, "packages/evals/docker/entrypoint.ts"),
	join(runtimeEvalRoot, "docker/entrypoint.ts"),
);
